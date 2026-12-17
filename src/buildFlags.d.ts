/* Build-time flags, replaced by webpack's DefinePlugin (webpack.config.js). */

/* True in development builds and in production builds made with `--env debug` (npm run build:test): the page exposes
   window.rooftopRampage.debug and the state hooks the test scripts read. False in the production build. */
declare const DEBUG_HOOKS: boolean;
