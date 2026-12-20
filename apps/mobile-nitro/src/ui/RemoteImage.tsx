// @effect-diagnostics globalFetch:off -- loads authenticated Grace artwork bytes for native ImageLoader.
import { coverMonogram, hashCoverHue } from "@grace/client-runtime";
import { Image, Text, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { platformFetch } from "../platform/globals.ts";
import { getGraceStore } from "../state/graceStore.ts";
import { hslToHex } from "./theme.ts";

const loaders = new Map<string, ImageLoader>();
const MAX_LOADERS = 300;

function imageLoaderFor(url: string, authHeader: string | null): ImageLoader {
  const key = `${authHeader ?? ""}|${url}`;
  const cached = loaders.get(key);
  if (cached !== undefined) return cached;
  if (loaders.size >= MAX_LOADERS) {
    const first = loaders.keys().next().value;
    if (first !== undefined) {
      const evicted = loaders.get(first);
      evicted?.dispose();
      loaders.delete(first);
    }
  }
  const loader = new ImageLoader(
    async () => {
      const response = await platformFetch(
        url,
        authHeader ? { headers: { Authorization: authHeader } } : undefined,
      );
      if (!response.ok) throw new Error(`Image request failed (${response.status})`);
      return response.arrayBuffer();
    },
    { allowCaching: true },
  );
  loaders.set(key, loader);
  return loader;
}

export function CoverArt(props: {
  readonly url: string | null;
  readonly label: string;
  readonly size: number;
  readonly cornerRadius?: number;
}) {
  const radius = props.cornerRadius ?? 8;
  const store = getGraceStore();
  const auth = store.api.getAuthHeader();

  if (props.url) {
    return (
      <Image
        image={imageLoaderFor(props.url, auth)}
        resizeMode="cover"
        layout={{ width: props.size, height: props.size, overflow: "hidden" }}
        style={{ cornerRadius: radius, background: "#27272A" }}
      />
    );
  }

  const hue = hashCoverHue(props.label);
  const bg = hslToHex(hue, 0.3, 0.24);
  return (
    <View
      layout={{
        width: props.size,
        height: props.size,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ cornerRadius: radius, background: bg }}
    >
      <Text
        fontSize={Math.max(12, Math.round(props.size * 0.36))}
        fontWeight="semibold"
        color="#F4F4F5"
      >
        {coverMonogram(props.label)}
      </Text>
    </View>
  );
}
