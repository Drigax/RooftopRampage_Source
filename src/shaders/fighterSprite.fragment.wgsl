// WGSL port of fighterSprite.fragment.glsl, used when the game renders with WebGPU.

varying vUV: vec2f;

var sheetSampler: sampler;
var sheet: texture_2d<f32>;
var paletteSampler: sampler;
var palette: texture_2d<f32>;

uniform paletteSize: f32;
uniform tint: vec4f;
uniform flash: vec4f;

@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    let texel = textureSampleLevel(sheet, sheetSampler, input.vUV, 0.0);
    let index = floor(texel.r * 255.0 + 0.5);
    let color = textureSampleLevel(palette, paletteSampler, vec2f((index + 0.5) / uniforms.paletteSize, 0.5), 0.0) * uniforms.tint;
    if (texel.a < 0.95) {
        discard;
    }
    fragmentOutputs.color = vec4f(mix(color.rgb, uniforms.flash.rgb, uniforms.flash.a), uniforms.tint.a);
}
