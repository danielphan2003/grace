import type { Track } from "@grace/contracts";

import type { RootNavigationProp } from "./routes.ts";

const creditedArtistsForTrack = (track: Track): ReadonlyArray<string> => {
  const values = (track.artists ?? []).map((artist) => artist.trim()).filter(Boolean);
  if (values.length > 0) return values;
  const display = track.artist.trim();
  return display.length > 0 ? [display] : [];
};

export const openArtistForTrack = (navigation: RootNavigationProp, track: Track): void => {
  const artists = creditedArtistsForTrack(track);
  if (artists.length > 1) {
    navigation.navigate("ArtistChooser", { artists });
    return;
  }
  if (artists.length === 1) {
    navigation.navigate("ArtistDetail", { artist: artists[0]! });
  }
};
