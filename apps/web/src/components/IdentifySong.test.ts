import { GraceHttpError } from "@grace/client-runtime";
import { describe, expect, it } from "vite-plus/test";
import { canRecordAudio, recognitionErrorMessage } from "./IdentifySong.tsx";

describe("IdentifySong helpers", () => {
  it("checks microphone and MediaRecorder availability", () => {
    expect(canRecordAudio({ mediaDevices: undefined, hasMediaRecorder: true })).toBe(false);
    expect(
      canRecordAudio({ mediaDevices: { getUserMedia: () => {} }, hasMediaRecorder: false }),
    ).toBe(false);
    expect(
      canRecordAudio({ mediaDevices: { getUserMedia: () => {} }, hasMediaRecorder: true }),
    ).toBe(true);
  });

  it("maps recognition failures to clear user-facing copy", () => {
    expect(recognitionErrorMessage(new Error("Permission denied"), false)).toBe(
      "Check microphone access and try again.",
    );
    expect(recognitionErrorMessage(new GraceHttpError("rate limited", 429), true)).toBe(
      "Recognition is busy or rate limited. Try again shortly.",
    );
    expect(recognitionErrorMessage(new GraceHttpError("unavailable", 503), true)).toBe(
      "Song recognition is unavailable on this server.",
    );
    expect(recognitionErrorMessage(new GraceHttpError("unsupported", 415), true)).toBe(
      "This browser recorded an unsupported audio format.",
    );
    expect(recognitionErrorMessage(new Error("unexpected"), true)).toBe(
      "Could not identify the clip. Try again.",
    );
  });
});
