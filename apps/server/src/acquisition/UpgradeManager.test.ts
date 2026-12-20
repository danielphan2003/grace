import { describe, expect, it } from "bun:test";

import { flattenSoulseekPollPayload, rankSoulseekCandidates } from "./UpgradeManager.js";

describe("@grace/server/acquisition/UpgradeManager", () => {
  it("flattens nested slskR responses and prioritizes free-slot FLAC matches", () => {
    const flattened = flattenSoulseekPollPayload({
      responses: [
        {
          username: "busy_peer",
          hasFreeUploadSlot: false,
          files: [
            {
              filename: "@@music\\Zimmer90\\What Love Is\\01 - What Love Is.flac",
              size: 26_000_000,
              bitRate: 920,
              length: 230,
            },
          ],
        },
        {
          username: "free_peer",
          hasFreeUploadSlot: true,
          files: [
            {
              filename: "@@music\\Zimmer90\\What Love Is\\01 - What Love Is.flac",
              size: 26_000_000,
              bitRate: 920,
              length: 230,
            },
            {
              filename: "@@music\\Zimmer90\\What Love Is\\01 - What Love Is.mp3",
              size: 9_200_000,
              bitRate: 320,
              length: 230,
            },
          ],
        },
      ],
    });

    expect(flattened).toHaveLength(3);
    const ranked = rankSoulseekCandidates(flattened, "Zimmer90", "What Love Is", 230_000);
    expect(ranked[0]?.codec).toBe("flac");
    expect(ranked[0]?.result.username).toBe("free_peer");
    expect(ranked[1]?.result.username).toBe("busy_peer");
    expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score);
  });
});
