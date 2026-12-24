package com.margelo.nitro.app.graceuikit

// Inspired by Rahkeen/MaterialGlass. Return the signed distance and its analytic
// gradient together so a three-button cluster needs just three box evaluations.
internal const val GRACE_GLASS_SHADER = """
  uniform shader backdrop;
  uniform int count;
  uniform float4 boxes[3]; // center, half extent
  uniform float3 corners;
  uniform float4 tones[3]; // unpremultiplied container color and tint strength
  uniform float2 joins;
  uniform float bevel;

  float3 roundedBox(float2 p, float4 box, float radius) {
    float2 v = p - box.xy;
    float2 q = abs(v) - box.zw + radius;
    float2 arc = max(q, 0.0);
    float len = length(arc);
    float2 axis = q.x > q.y ? float2(1, 0) : float2(0, 1);
    float2 grad = len > 0.0001 ? arc / len : axis;
    return float3(len + min(max(q.x, q.y), 0.0) - radius, sign(v) * grad);
  }

  // The derivative of the polynomial smooth minimum uses the same mixing
  // weight as the two container colors, including across the joining fillet.
  float3 smoothUnion(float3 a, float3 b, float k, out float weight) {
    weight = clamp(0.5 + 0.5 * (a.x - b.x) / max(k, 0.001), 0.0, 1.0);
    float3 field = mix(a, b, weight);
    field.x -= k * weight * (1.0 - weight);
    return field;
  }

  half4 main(float2 p) {
    float3 field = roundedBox(p, boxes[0], corners.x);
    float4 tint = tones[0];
    if (count == 3) {
      float w;
      field = smoothUnion(field, roundedBox(p, boxes[1], corners.y), joins.x, w);
      tint = mix(tint, tones[1], w);
      field = smoothUnion(field, roundedBox(p, boxes[2], corners.z), joins.y, w);
      tint = mix(tint, tones[2], w);
    }
    float depth = -field.x;
    if (depth < -0.75) return half4(0);
    if (depth >= bevel) {
      return half4(mix(float3(backdrop.eval(p).rgb), tint.rgb, tint.a), 1.0);
    }

    // Quarter-ellipse height profile. Extrusion is one third of bevel width.
    float u = clamp(1.0 - depth / bevel, 0.0, 1.0);
    float height = sqrt(max(1.0 - u * u, 0.0025));
    float3 n = normalize(float3(field.yz * u, 3.0 * height));
    float3 ray = refract(float3(0, 0, -1), n, 1.0 / 1.5);
    float2 bend = ray.xy * (2.4 * bevel);
    float2 split = bend * (0.075 * u);
    float3 seen = float3(backdrop.eval(p + bend + split).r,
                         backdrop.eval(p + bend).g,
                         backdrop.eval(p + bend - split).b);
    float fresnel = 1.0 - n.z;
    float axis = dot(n.xy, float2(0.707107)) / max(length(n.xy), 0.001);
    float light = 0.15 + 0.85 * pow(abs(axis), 4.0);
    float sheen = (1.0 - smoothstep(0.0, 0.13 * bevel, depth)) * 0.12;
    float3 color = mix(seen, tint.rgb, tint.a - 0.29 * u * u);
    color += (0.62 * fresnel + sheen) * light;
    float coverage = smoothstep(-0.75, 0.75, depth);
    return half4(clamp(color, 0.0, 1.0), 1.0) * coverage;
  }
"""
