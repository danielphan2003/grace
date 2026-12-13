import { View } from "react-native";
export interface EqualizerBarsProps {
  readonly isPlaying: boolean;
  readonly color: string;
  readonly height?: number;
  readonly barWidth?: number;
  readonly gap?: number;
}

export function EqualizerBars({
  isPlaying,
  color,
  height = 13,
  barWidth = 2.5,
  gap = 2,
}: EqualizerBarsProps) {
  return (
    <View
      pointerEvents="none"
      className="flex-row items-end justify-center"
      style={{ height, gap }}
    >
      {[0.5, 1, 0.7].map((scale) => (
        <View
          key={scale}
          style={{
            height: height * (isPlaying ? scale : 0.25),
            width: barWidth,
            borderRadius: barWidth,
            backgroundColor: color,
          }}
        />
      ))}
    </View>
  );
}
