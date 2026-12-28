// Places a camera-facing quad and its sheet cell the way Babylon's sprite vertex shader does.
precision highp float;

// Quad corner in 0..1, inset by the sprite epsilon.
attribute vec3 position;

uniform mat4 view;
uniform mat4 projection;
uniform vec3 center;
uniform vec2 size;
// Cell origin and size in sheet UVs, row 0 at the top.
uniform vec4 cellInfo;
// 1 mirrors the cell horizontally (x) or vertically (y).
uniform vec2 inverts;

varying vec2 vUV;

void main(void) {
    vec3 viewPos = (view * vec4(center, 1.0)).xyz;
    viewPos.xy += (position.xy - 0.5) * size;
    gl_Position = projection * vec4(viewPos, 1.0);
    vec2 uvOffset = vec2(abs(position.x - inverts.x), abs(1.0 - position.y - inverts.y));
    vUV = cellInfo.xy + cellInfo.zw * uvOffset;
}
