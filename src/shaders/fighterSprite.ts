import { ShaderStore } from "@babylonjs/core/Engines/shaderStore";
import vertexGLSL from "./fighterSprite.vertex.glsl";
import fragmentGLSL from "./fighterSprite.fragment.glsl";
import vertexWGSL from "./fighterSprite.vertex.wgsl";
import fragmentWGSL from "./fighterSprite.fragment.wgsl";

/* Name to pass as a ShaderMaterial shader path: Babylon finds the shaders in the store for the engine's language without a network request. */
export const FIGHTER_SPRITE_SHADER_NAME = "fighterSprite";

ShaderStore.ShadersStore[FIGHTER_SPRITE_SHADER_NAME + "VertexShader"] = vertexGLSL;
ShaderStore.ShadersStore[FIGHTER_SPRITE_SHADER_NAME + "PixelShader"] = fragmentGLSL;
ShaderStore.ShadersStoreWGSL[FIGHTER_SPRITE_SHADER_NAME + "VertexShader"] = vertexWGSL;
ShaderStore.ShadersStoreWGSL[FIGHTER_SPRITE_SHADER_NAME + "PixelShader"] = fragmentWGSL;
