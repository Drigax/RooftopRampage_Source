// Colors an index sheet pixel from the fighter's palette, then applies its tint and flash.
precision highp float;

varying vec2 vUV;

// Index sheet: palette index i stored as red i/255, alpha 0 or 1.
uniform sampler2D sheet;
// One texel per palette index.
uniform sampler2D palette;
uniform float paletteSize;
// Multiplies the palette color; above 1 brightens it.
uniform vec4 tint;
// Mixes the tinted color toward rgb by a.
uniform vec4 flash;

void main(void) {
    vec4 texel = texture2D(sheet, vUV);
    if (texel.a < 0.95) {
        discard;
    }
    float index = floor(texel.r * 255.0 + 0.5);
    vec4 color = texture2D(palette, vec2((index + 0.5) / paletteSize, 0.5)) * tint;
    gl_FragColor = vec4(mix(color.rgb, flash.rgb, flash.a), tint.a);
}
