import { ShaderStore } from "@babylonjs/core/Engines/shaderStore";
import crtGLSL from "./crt.fragment.glsl";
import crtWGSL from "./crt.fragment.wgsl";

/* Name to pass as a PostProcess fragment URL: Babylon finds the shader in the store for the engine's language without a network request. */
export const CRT_SHADER_NAME = "crt";

ShaderStore.ShadersStore[CRT_SHADER_NAME + "PixelShader"] = crtGLSL;
ShaderStore.ShadersStoreWGSL[CRT_SHADER_NAME + "PixelShader"] = crtWGSL;
