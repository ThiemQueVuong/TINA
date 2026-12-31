import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { sanitizeToolUiPayload, type UiTranscriptHitsPayload, type UiTranscriptWindowPayload } from "../../surfaces/chatMeta";
import { ToolCardUserContext, TranscriptExcerptCard } from "../ToolResultCards";

const USER_PHOTO = "https://lh3.googleusercontent.com/a/quang-photo=s96-c";
const ALICE_PHOTO = "https://lh5.googleusercontent.com/a/alice-meet=s96-c";
const TEAMS_AVATAR_RAW = "/transcripts/by-id/122/speakers/11111111-1111-4111-8111-111111111111/avatar?v=deadbeef01";
const TEAMS_AVATAR_API = "/api/transcripts/by-id/122/speakers/11111111-1111-4111-8111-111111111111/avatar?v=deadbeef01";
const DISCORD_AVATAR = "https://cdn.discordapp.com/avatars/123456789012345678/a_deadbeef1234.webp?size=128";
const DISCORD_ATTACHMENT = "https://cdn.discordapp.com/attachments/123456789012345678/987654321098765432/evil.png";

afterEach(cleanup);

describe("TranscriptExcerptCard speaker avatars", () => {
  it("sanitizes speaker_avatar_url strictly in chatMeta for both transcript_window and transcript_hits", () => {
    const win = sanitizeToolUiPayload({
      kind: "transcript_window",
      version: 1,
      meeting_id: 12,
      title: "Sync",
      total: 4,
      truncated: false,
      segments: [
        { start_ms: 0, end_ms: 1000, speaker: "Alice", speaker_avatar_url: ALICE_PHOTO, text: "Valid" },
        { start_ms: 1000, end_ms: 2000, speaker: "Bob", speaker_avatar_url: "https://evil.example/a.png", text: "Evil host" },
        { start_ms: 2000, end_ms: 3000, speaker: "Unknown Speaker", speaker_avatar_url: ALICE_PHOTO, text: "Unknown" },
        { start_ms: 3000, end_ms: 4000, speaker: "Alice (unverified)", speaker_avatar_url: ALICE_PHOTO, text: "Unverified" },
        { start_ms: 4000, end_ms: 5000, speaker: "Minh Tran", speaker_avatar_url: TEAMS_AVATAR_RAW, text: "Teams avatar" },
        { start_ms: 5000, end_ms: 6000, speaker: "Mallory", speaker_avatar_url: "/api/admin/secret", text: "Bad path" },
        { start_ms: 6000, end_ms: 7000, speaker: "Nam", speaker_avatar_url: DISCORD_AVATAR, text: "Discord avatar" },
        { start_ms: 7000, end_ms: 8000, speaker: "Eve", speaker_avatar_url: DISCORD_ATTACHMENT, text: "Discord attachment blocked" },
      ],
    }) as UiTranscriptWindowPayload;

    expect(win.segments[0].speaker_avatar_url).toBe(ALICE_PHOTO);
    expect(win.segments[1].speaker_avatar_url).toBeUndefined();
    expect(win.segments[2].speaker_avatar_url).toBeUndefined();
    expect(win.segments[3].speaker_avatar_url).toBeUndefined();
    expect(win.segments[4].speaker_avatar_url).toBe(TEAMS_AVATAR_API);
    expect(win.segments[5].speaker_avatar_url).toBeUndefined();
    expect(win.segments[6].speaker_avatar_url).toBe(DISCORD_AVATAR);
    expect(win.segments[7].speaker_avatar_url).toBeUndefined();

    const hits = sanitizeToolUiPayload({
      kind: "transcript_hits",
      version: 1,
      query: "sync",
      total: 2,
      truncated: false,
      hits: [
        { meeting_id: 12, meeting_title: "Sync", start_ms: 0, speaker: "Alice", speaker_avatar_url: ALICE_PHOTO, text: "Valid hit" },
        { meeting_id: 12, meeting_title: "Sync", start_ms: 1000, speaker: "Carol", speaker_avatar_url: "http://lh3.googleusercontent.com/insecure.png", text: "HTTP" },
      ],
    }) as UiTranscriptHitsPayload;

    expect(hits.hits[0].speaker_avatar_url).toBe(ALICE_PHOTO);
    expect(hits.hits[1].speaker_avatar_url).toBeUndefined();
  });

  it("renders signed-in user avatar on matching speaker, captured Google avatar on others, and initials fallback", () => {
    const payload: UiTranscriptHitsPayload = {
      kind: "transcript_hits",
      version: 1,
      query: "roadmap",
      total: 3,
      truncated: false,
      hits: [
        {
          meeting_id: 1,
          meeting_title: "Weekly",
          segment_id: "s1",
          speaker: "Le Quang",
          start_ms: 1000,
          text: "Let us review roadmap",
        },
        {
          meeting_id: 1,
          meeting_title: "Weekly",
          segment_id: "s2",
          speaker: "Alice Nguyen",
          speaker_avatar_url: ALICE_PHOTO,
          start_ms: 2000,
          text: "Roadmap looks great",
        },
        {
          meeting_id: 1,
          meeting_title: "Weekly",
          segment_id: "s3",
          speaker: "Minh Tran",
          speaker_avatar_url: TEAMS_AVATAR_RAW,
          start_ms: 2500,
          text: "Teams thumbnail works",
        },
        {
          meeting_id: 1,
          meeting_title: "Weekly",
          segment_id: "s4",
          speaker: "David",
          start_ms: 3000,
          text: "Roadmap agreed",
        },
      ],
    };

    const { container } = render(
      <ToolCardUserContext.Provider
        value={{ name: "Quang Thanh", email: "lethanhquang094@gmail.com", image: USER_PHOTO }}
      >
        <TranscriptExcerptCard payload={payload} />
      </ToolCardUserContext.Provider>,
    );

    const imgs = [...container.querySelectorAll("img")].map((el) => el.getAttribute("src"));
    expect(imgs).toEqual([USER_PHOTO, ALICE_PHOTO, TEAMS_AVATAR_API]);
    expect(screen.getByText("D")).toBeTruthy();
    expect(screen.queryByText("L")).toBeNull();
    expect(screen.queryByText("A")).toBeNull();
    expect(screen.queryByText("M")).toBeNull();
  });
});
