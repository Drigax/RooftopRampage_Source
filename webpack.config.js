const path = require("path");
const fs = require('fs');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const CopyWebpackPlugin = require('copy-webpack-plugin');
const { DefinePlugin } = require('webpack');
const { execSync } = require('child_process');

/* The commit the build is made from, or "dev" outside a git checkout: the matchmaking server pairs only peers of
   one build, since both must run the same simulation. */
function netBuild() {
    try {
        return execSync('git rev-parse --short=12 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch {
        return 'dev';
    }
}
const appDirectory = fs.realpathSync(process.cwd());

module.exports = (env, argv) => ({
    //context: __dirname,
    entry: path.resolve(appDirectory, "src/game.ts"),
    output: {
        filename: 'js/rooftopRampage.js',
        clean: true
    },
    resolve: {
        extensions: [".tsx", ".ts", ".js"],
        /* rollback-netcode loads pako only for its compressing transport, which the game does not use. */
        alias: { pako: false }
    },
    /* Production builds ship without source maps: an inline eval source map more than doubles the bundle players download. */
    devtool: argv.mode === 'production' ? false : 'eval-source-map',
    devServer: {
        host: '0.0.0.0',
        port: 3000,
        allowedHosts: 'all',
        static: path.resolve(appDirectory, "public"),
        hot: true
    },
    module: {
        rules: [
            {
              /* Shader sources are bundled as strings and registered in Babylon's ShaderStore. */
              test: /\.(glsl|wgsl)$/,
              type: "asset/source"
            },
            {
              test: /\.tsx?$/,
              use: "ts-loader",
              exclude: /node_modules/
            },
        ]
    },
    plugins: [
        /* Debug and test hooks: in development builds and in `--env debug` builds (npm run build:test), never in the
           production build. */
        new DefinePlugin({
            DEBUG_HOOKS: JSON.stringify(argv.mode !== 'production' || !!(env && env.debug)),
            NET_BUILD: JSON.stringify(netBuild())
        }),
        new CopyWebpackPlugin({ //uncomment for for production build.
            patterns: [
                { from: 'public', globOptions: { ignore: ['**/index.html'] } }
            ]
        }),
        new HtmlWebpackPlugin({
            inject: true,
            template: path.resolve(appDirectory, "public/index.html"),
            inject: 'body',
            scriptLoading: 'blocking',
            /* The How to Play cards color the gunman's index sheet with the palettes from his sprite manifest. */
            templateParameters: {
                gunmanSprites: JSON.stringify((({ sheet, palettes }) => ({ sheet, palettes }))(require('./src/data/gunman.sprites.json')))
            }
        }),
    ],
    mode: "development",
    optimization: {
        usedExports: true,
    }
});
