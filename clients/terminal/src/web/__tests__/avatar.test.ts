import { describe, expect, it } from "vitest";
import {
  resolveSpeakerAvatarImage,
  resolveUserAvatarImage,
  validDiscordAvatarUrl,
  validGoogleAvatarUrl,
  validSpeakerAvatarUrl,
} from "../Avatar";

describe("resolveUserAvatarImage", () => {
  const user = { name: "Nam Thái Việt", image: "https://example.com/nam.jpg" };

  it("matches exact and reordered Vietnamese names with diacritics", () => {
    expect(resolveUserAvatarImage("Nam Thái Việt", user)).toBe(user.image);
    expect(resolveUserAvatarImage("Thái Việt Nam", user)).toBe(user.image);
    expect(resolveUserAvatarImage("Nam Viet", user)).toBe(user.image);
  });

  it("matches abbreviated Microsoft Teams display names against the signed-in user", () => {
    expect(resolveUserAvatarImage("v nam", user)).toBe(user.image);
    expect(resolveUserAvatarImage("Nam V.", user)).toBe(user.image);
    expect(resolveUserAvatarImage("T. V. Nam", user)).toBe(user.image);
    expect(resolveUserAvatarImage("v nam (Guest)", user)).toBe(user.image);
    expect(resolveUserAvatarImage("v nam (Bạn)", user)).toBe(user.image);
    expect(resolveUserAvatarImage("v nam (Ba\u0323n)", user)).toBe(user.image);
    expect(resolveUserAvatarImage("v nam (Kha\u0301ch)", user)).toBe(user.image);
  });

  it("blocks unverified spoofing, reverse-direction leaks, digits, and catastrophic backtracking", () => {
    expect(resolveUserAvatarImage("v nam (External) (Unverified)", user)).toBeNull();
    expect(resolveUserAvatarImage("Nam Thái Việt (Unverified)", user)).toBeNull();
    expect(resolveUserAvatarImage("Văn Nam", { name: "v nam", image: user.image })).toBeNull();
    expect(resolveUserAvatarImage("Nam 2", { name: "Nam 2026", image: user.image })).toBeNull();

    const repeatedUser = {
      name: "x aa ab ac ad ae af ag ah ai aj ak ba",
      image: user.image,
    };
    const repeatedPerson = "x " + "a ".repeat(12).trim();
    const started = performance.now();
    expect(resolveUserAvatarImage(repeatedPerson, repeatedUser)).toBeNull();
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("does not leak the user's avatar onto other participants or ambiguous initials", () => {
    expect(resolveUserAvatarImage("Văn Nam", user)).toBeNull();
    expect(resolveUserAvatarImage("v minh", user)).toBeNull();
    expect(resolveUserAvatarImage("n v", user)).toBeNull();
    expect(resolveUserAvatarImage("v v nam", user)).toBeNull();
    expect(resolveUserAvatarImage("Nam", user)).toBeNull();
    expect(resolveUserAvatarImage("Unknown speaker", user)).toBeNull();
    expect(resolveUserAvatarImage("", user)).toBeNull();
  });

  it("matches surname variants confirmed by the signed-in user's email without substring leaks", () => {
    const quang = {
      name: "Quang Thanh",
      email: "lethanhquang094@gmail.com",
      image: "https://lh3.googleusercontent.com/a/quang=s96-c",
    };
    expect(resolveUserAvatarImage("Le Quang", quang)).toBe(quang.image);
    expect(resolveUserAvatarImage("Lê Quang", quang)).toBe(quang.image);
    expect(resolveUserAvatarImage("Quang Lê", quang)).toBe(quang.image);
    expect(resolveUserAvatarImage("Le Thanh Quang", quang)).toBe(quang.image);
    expect(resolveUserAvatarImage("Le Quang (Guest)", quang)).toBe(quang.image);

    // Must not match unrelated surnames, substrings of user.name ("anh" inside "thanh"), or unverified labels
    expect(resolveUserAvatarImage("Tran Quang", quang)).toBeNull();
    expect(resolveUserAvatarImage("Anh Quang", quang)).toBeNull();
    expect(resolveUserAvatarImage("Le Minh", quang)).toBeNull();
    expect(resolveUserAvatarImage("Quang", quang)).toBeNull();
    expect(resolveUserAvatarImage("Le Quang (Unverified)", quang)).toBeNull();
  });

  it("returns null when the signed-in user has no avatar image", () => {
    expect(resolveUserAvatarImage("v nam", { name: "Nam Thái Việt", image: null })).toBeNull();
  });
});

describe("resolveSpeakerAvatarImage", () => {
  const currentUser = { name: "Quang Thanh", image: "https://lh3.googleusercontent.com/a/me=s96-c" };
  const otherAvatar = "https://lh4.googleusercontent.com/a-/other-participant=s96-c";

  it("shows captured Google Meet avatars for other participants", () => {
    expect(resolveSpeakerAvatarImage(otherAvatar, "Minh Anh", currentUser)).toBe(otherAvatar);
  });

  it("prefers captured Google Meet avatar and falls back to signed-in user photo for self", () => {
    expect(resolveSpeakerAvatarImage(otherAvatar, "Quang Thanh", currentUser)).toBe(otherAvatar);
    expect(resolveSpeakerAvatarImage(undefined, "Quang Thanh", currentUser)).toBe(currentUser.image);
    expect(resolveSpeakerAvatarImage(undefined, "Minh Anh", currentUser)).toBeNull();
  });

  it("normalizes authenticated Teams/meeting-local speaker avatar paths and blocks traversal", () => {
    const rawPath = "/transcripts/by-id/122/speakers/01234567-89ab-cdef-0123-456789abcdef/avatar?v=a1b2c3d4e5f6";
    const apiPath = `/api${rawPath}`;
    expect(validSpeakerAvatarUrl(rawPath)).toBe(apiPath);
    expect(validSpeakerAvatarUrl(apiPath)).toBe(apiPath);
    expect(resolveSpeakerAvatarImage(rawPath, "Alice Nguyen", currentUser)).toBe(apiPath);
    expect(validSpeakerAvatarUrl("/transcripts/by-id/122/speakers/../evil/avatar")).toBeNull();
    expect(validSpeakerAvatarUrl("/transcripts/by-id/122/speakers/not-a-uuid/avatar")).toBeNull();
    expect(validSpeakerAvatarUrl("/api/admin/users")).toBeNull();
  });

  it("validates captured Discord CDN participant avatars and blocks untrusted hosts or paths", () => {
    const discordAvatar = "https://cdn.discordapp.com/avatars/123456789012345678/a_deadbeef1234.webp?size=128";
    const discordEmbed = "https://cdn.discordapp.com/embed/avatars/2.png";
    expect(validDiscordAvatarUrl(discordAvatar)).toBe(discordAvatar);
    expect(validSpeakerAvatarUrl(discordAvatar)).toBe(discordAvatar);
    expect(validSpeakerAvatarUrl(discordEmbed)).toBe(discordEmbed);
    expect(resolveSpeakerAvatarImage(discordAvatar, "Minh Anh", currentUser)).toBe(discordAvatar);
    expect(validDiscordAvatarUrl("https://cdn.discordapp.com/attachments/1/2/file.png")).toBeNull();
    expect(validDiscordAvatarUrl("http://cdn.discordapp.com/embed/avatars/2.png")).toBeNull();
    expect(validDiscordAvatarUrl("https://evil.example/avatars/123456789012345678/a.webp")).toBeNull();
  });

  it("rejects untrusted URLs, unknown speakers, and unverified labels", () => {
    expect(validGoogleAvatarUrl("http://lh3.googleusercontent.com/a/me")).toBeNull();
    expect(validGoogleAvatarUrl("https://evil.example.com/a/me.png")).toBeNull();
    expect(validGoogleAvatarUrl("https://user@lh3.googleusercontent.com/a/me")).toBeNull();
    expect(validGoogleAvatarUrl("https://lh3.googleusercontent.com:8443/a/me")).toBeNull();
    expect(resolveSpeakerAvatarImage("https://evil.example.com/a/me.png", "Minh Anh", currentUser)).toBeNull();
    expect(resolveSpeakerAvatarImage(otherAvatar, "Unknown speaker", currentUser)).toBeNull();
    expect(resolveSpeakerAvatarImage(otherAvatar, "Minh Anh (Unverified)", currentUser)).toBeNull();
  });
});
