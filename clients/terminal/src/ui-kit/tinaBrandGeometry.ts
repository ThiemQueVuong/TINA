/**
 * Canonical V2 Arched Pro geometric primitives for the MeetTINA brand mark
 * (64×64 square viewBox: superellipse conversation bubble + G1-rounded tail +
 * 5-bar arched Acoustic Wave T).
 */
export const TINA_BUBBLE_PATH =
  "M18.5 4.5 H45.5 C54.2 4.5 60 10.3 60 19 V35 C60 43.7 54.2 49.5 45.5 49.5 H30.6 C29.3 49.5 28.1 49.9 27.1 50.7 L17.9 58.3 C16.3 59.6 14 58.5 14 56.4 V50.6 C14 49.5 13.3 48.6 12.2 48.2 C7.1 46.3 4 41.4 4 35 V19 C4 10.3 9.8 4.5 18.5 4.5 Z";

export const TINA_RIM_PATH =
  "M18.5 5.4 H45.5 C53.7 5.4 59.1 10.8 59.1 19 V35 C59.1 43.2 53.7 48.6 45.5 48.6 H30.6 C29.1 48.6 27.7 49.1 26.5 50.0 L17.3 57.6 C16.3 58.4 14.9 57.7 14.9 56.4 V50.6 C14.9 49.1 13.9 47.8 12.5 47.3 C7.8 45.6 4.9 41.0 4.9 35 V19 C4.9 10.8 10.3 5.4 18.5 5.4 Z";

export interface TinaWaveBarSpec {
  readonly key: "outer1" | "inner1" | "center" | "inner2" | "outer2";
  readonly role: "outer" | "inner" | "center";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rx: number;
}

export const TINA_WAVE_BARS: readonly TinaWaveBarSpec[] = [
  { key: "outer1", role: "outer", x: 12.4, y: 15.4, width: 5.2, height: 9.2, rx: 2.6 },
  { key: "inner1", role: "inner", x: 20.3, y: 14.2, width: 5.6, height: 15.2, rx: 2.8 },
  { key: "center", role: "center", x: 28.8, y: 12.8, width: 6.4, height: 30.2, rx: 3.2 },
  { key: "inner2", role: "inner", x: 38.1, y: 14.2, width: 5.6, height: 15.2, rx: 2.8 },
  { key: "outer2", role: "outer", x: 46.4, y: 15.4, width: 5.2, height: 9.2, rx: 2.6 },
] as const;
