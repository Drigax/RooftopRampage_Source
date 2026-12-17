/* Shader files are bundled as text by webpack's asset/source rule. */
declare module "*.glsl" {
    const source: string;
    export default source;
}
declare module "*.wgsl" {
    const source: string;
    export default source;
}
