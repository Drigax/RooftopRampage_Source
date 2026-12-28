// WGSL port of fighterSprite.vertex.glsl, used when the game renders with WebGPU.

attribute position: vec3f;

uniform view: mat4x4f;
uniform projection: mat4x4f;
uniform center: vec3f;
uniform size: vec2f;
uniform cellInfo: vec4f;
uniform inverts: vec2f;

varying vUV: vec2f;

@vertex
fn main(input: VertexInputs) -> FragmentInputs {
    let corner = input.position.xy;
    var viewPos = (uniforms.view * vec4f(uniforms.center, 1.0)).xyz;
    viewPos = vec3f(viewPos.xy + (corner - 0.5) * uniforms.size, viewPos.z);
    vertexOutputs.position = uniforms.projection * vec4f(viewPos, 1.0);
    let uvOffset = vec2f(abs(corner.x - uniforms.inverts.x), abs(1.0 - corner.y - uniforms.inverts.y));
    vertexOutputs.vUV = uniforms.cellInfo.xy + uniforms.cellInfo.zw * uvOffset;
}
