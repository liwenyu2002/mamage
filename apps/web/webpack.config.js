// webpack.config.js
const path = require('path');
const apiDocAssets = require('./api-docs/render.cjs');
const fs = require('fs');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');

// 轻量 .env 加载（无 dotenv 依赖）：让构建 templateParameters(MAMAGE_*) 可靠地从项目根 .env 读取，
// 否则标准 `npm run build`（不在 shell 里手动 export）会让这些变量全部落到默认空值——
// 例如 MAMAGE_DISABLE_DIRECT_UPLOAD 丢失后直传开关失效，上传又会打向私网 S3 端点常态 409。
// 已在 shell 环境显式设置的变量优先，不被 .env 覆盖。
try {
  const envPath = path.resolve(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach((line) => {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (!m || process.env[m[1]] !== undefined) return;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      process.env[m[1]] = v;
    });
  }
} catch (e) { /* .env 可选，缺失或不可读不影响构建 */ }

const nodeModulePackageTest = (packages) => (module) => {
  const resource = module.nameForCondition && module.nameForCondition();
  if (!resource) return false;

  const normalized = resource.replace(/\\/g, '/');
  return packages.some((pkg) => normalized.includes(`/node_modules/${pkg}/`));
};

const publicAssets = [
  'robots.txt',
  'licenses/liquid-glass.txt',
  '.well-known/security.txt',
  'favicon.svg',
  'favicon.png',
  'favicon-16x16.png',
  'favicon-32x32.png',
  'apple-touch-icon.png',
  'site.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

class CopyPublicAssetsPlugin {
  apply(compiler) {
    compiler.hooks.afterEmit.tapPromise('CopyPublicAssetsPlugin', async () => {
      const docs = apiDocAssets();
      await fs.promises.writeFile(path.join(compiler.options.output.path, docs.filename), docs.script);
      await fs.promises.writeFile(path.join(compiler.options.output.path, 'api-docs.html'), docs.html);
      await Promise.all(publicAssets.map(async (asset) => {
        const from = path.resolve(__dirname, 'public', asset);
        const to = path.resolve(compiler.options.output.path, asset);
        await fs.promises.mkdir(path.dirname(to), { recursive: true });
        await fs.promises.copyFile(from, to);
      }));
    });
  }
}

function pageTemplate(options) {
  return new HtmlWebpackPlugin({
    ...options,
    template: './public/index.html',
    // Inject runtime config values into generated HTML.
    templateParameters: {
      MAMAGE_COS_BASE: process.env.MAMAGE_COS_BASE || '',
      MAMAGE_API_BASE: process.env.MAMAGE_API_BASE || '',
      MAMAGE_UPLOAD_API_BASE: process.env.MAMAGE_UPLOAD_API_BASE || '',
      MAMAGE_UPLOAD_LAN_BASES: process.env.MAMAGE_UPLOAD_LAN_BASES || '',
      MAMAGE_DISABLE_DIRECT_UPLOAD: process.env.MAMAGE_DISABLE_DIRECT_UPLOAD || '',
    }
  });
}

module.exports = (_env, argv) => ({
  entry: { main: './src/index.jsx', ...(argv.mode === 'production' ? { 'college-feed-page': './src/collegeFeedEntry.jsx', 'public-share-page': './src/publicShareEntry.jsx' } : {}) },
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'bundle.[contenthash].js',
    chunkFilename: 'bundle.[name].[contenthash].js',
    publicPath: '/',
    // 保留历史哈希包：部署新版本后，边缘/浏览器里未过期的旧 HTML 引用的旧 chunk
    // 依然可加载，避免"原地覆盖删旧文件 → 旧页面白屏"。dist 会缓慢累积，定期手动清理即可。
    clean: {
      keep: /^(?:bundle\.[^/]+\.(?:js|css)(?:\.LICENSE\.txt)?|bundle\.[^/]+\.(?:js|css)\.map)$/,
    },
  },
  mode: 'development',
  optimization: {
    moduleIds: 'deterministic',
    chunkIds: 'deterministic',
    runtimeChunk: 'single',
    splitChunks: {
      chunks: 'all',
      maxInitialRequests: 12,
      maxAsyncRequests: 12,
      minSize: 20000,
      cacheGroups: {
        // Keep a cold dashboard visit independent of the API-key-only feed entry.
        default: { chunks: 'async', minChunks: 2, priority: -20, reuseExistingChunk: true },
        // Every page uses React and the same transpilation helpers. Cache them in one request.
        uiRuntime: {
          test: nodeModulePackageTest(['react', 'react-dom', 'scheduler', '@babel/runtime']),
          name: 'vendor-ui-runtime',
          priority: 40,
          enforce: true,
          reuseExistingChunk: true,
        },
        exportTools: {
          test: nodeModulePackageTest(['html-to-image', 'marked']),
          name: 'vendor-export-tools',
          chunks: 'async',
          priority: 30,
          enforce: true,
          reuseExistingChunk: true,
        },
        vendors: {
          test: /[\\/]node_modules[\\/]/,
          name: 'vendor-async-common',
          chunks: 'async',
          priority: -10,
          maxSize: 180000,
          reuseExistingChunk: true,
        },
      },
    },
  },
  resolve: {
    extensions: ['.ts', '.tsx', '.js', '.jsx'],
  },
  module: {
    rules: [
      {
        test: /\.(js|jsx|ts|tsx)$/,
        exclude: /node_modules/,
        use: {
          loader: 'babel-loader',
          options: {
            cwd: __dirname,
            plugins: [['@babel/plugin-transform-runtime', { version: require('@babel/runtime/package.json').version }]],
            presets: [
              '@babel/preset-env',
              ['@babel/preset-react', { runtime: 'automatic' }],
              // 新模块用 TS；老文件保持 JS，两者同一套 loader（只剥离类型，不做类型检查）
              '@babel/preset-typescript',
            ],
          },
        },
      },
      {
        test: /\.css$/,
        use: ({ resource }) => [
          argv.mode === 'production' ? MiniCssExtractPlugin.loader : 'style-loader',
          'css-loader',
          ...(resource === path.resolve(__dirname, 'src/ui/liquidGlassKit.css') ? ['postcss-loader'] : []),
        ],
      },
    ],
  },
  plugins: [
    ...(argv.mode === 'production' ? [new MiniCssExtractPlugin({
      filename: 'bundle.[contenthash].css',
      chunkFilename: 'bundle.[name].[contenthash].css',
    })] : []),
    pageTemplate({ chunks: ['main'] }),
    ...(argv.mode === 'production' ? [
      pageTemplate({ chunks: ['college-feed-page'], filename: 'college-window-feed.html' }),
      pageTemplate({ chunks: ['public-share-page'], filename: 'public-share.html' }),
    ] : []),
    new CopyPublicAssetsPlugin(),
  ],
});
