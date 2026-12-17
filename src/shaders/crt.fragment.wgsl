// WGSL port of crt.fragment.glsl, used when the game renders with WebGPU.

varying vUV: vec2f;
var textureSamplerSampler: sampler;
var textureSampler: texture_2d<f32>;

uniform curvature: vec2f;
uniform screenResolution: vec2f;
uniform scanLineOpacity: vec2f;
uniform vignetteOpacity: f32;
uniform brightness: f32;
uniform vignetteRoundness: f32;

const PI: f32 = 3.1415926538;

// As we near the edge of our screen apply greater distortion using a sinusoid.
fn curveRemapUV(uvIn: vec2f) -> vec2f {
    var uv = uvIn * 2.0 - 1.0;
    let offset = abs(uv.yx) / uniforms.curvature;
    uv = uv + uv * offset * offset;
    return uv * 0.5 + 0.5;
}

fn scanLineIntensity(uv: f32, resolution: f32, opacity: f32) -> vec4f {
    var intensity = sin(uv * resolution * PI * 2.0);
    intensity = ((0.5 * intensity) + 0.5) * 0.9 + 0.1;
    return vec4f(vec3f(pow(intensity, opacity)), 1.0);
}

fn vignetteIntensity(uv: vec2f, resolution: vec2f, opacity: f32, roundness: f32) -> vec4f {
    let intensity = uv.x * uv.y * (1.0 - uv.x) * (1.0 - uv.y);
    return vec4f(vec3f(clamp(pow((resolution.x / roundness) * intensity, opacity), 0.0, 1.0)), 1.0);
}

@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
    let remappedUV = curveRemapUV(input.vUV);
    var baseColor = textureSample(textureSampler, textureSamplerSampler, remappedUV);

    baseColor *= vignetteIntensity(remappedUV, uniforms.screenResolution, uniforms.vignetteOpacity, uniforms.vignetteRoundness);

    baseColor *= scanLineIntensity(remappedUV.x, uniforms.screenResolution.y, uniforms.scanLineOpacity.x);
    baseColor *= scanLineIntensity(remappedUV.y, uniforms.screenResolution.x, uniforms.scanLineOpacity.y);

    baseColor *= vec4f(vec3f(uniforms.brightness), 1.0);

    if (remappedUV.x < 0.0 || remappedUV.y < 0.0 || remappedUV.x > 1.0 || remappedUV.y > 1.0) {
        fragmentOutputs.color = vec4f(0.0, 0.0, 0.0, 1.0);
    } else {
        fragmentOutputs.color = baseColor;
    }
}
