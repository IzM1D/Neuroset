import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { codeCliBaseUrl, codeCliLocalProxy } from './src/codeCli';

export default defineConfig(({ command, isPreview, mode }) => {
  const dev = command === 'serve' && !isPreview;
  const env = dev ? loadEnv(mode, process.cwd(), ['CODE_CLI_API_KEY', 'VITE_CODE_CLI_LOCAL_PROFILE']) : {};
  const localProfile = env.VITE_CODE_CLI_LOCAL_PROFILE === 'true';
  const apiKey = env.CODE_CLI_API_KEY?.trim();
  return {
    plugins: [react(), viteStaticCopy({
      targets: ['cmaps', 'iccs', 'standard_fonts', 'wasm'].map(directory => ({
        src: `node_modules/pdfjs-dist/${directory}/*`,
        dest: `pdfjs/${directory}`,
        rename: { stripBase: true },
      })),
    })],
    // Relative assets work on both username.github.io and username.github.io/repository/.
    base: './',
    server: localProfile ? {
      proxy: {
        [`^${codeCliLocalProxy}/(?:models|chat/completions|images/generations)$`]: {
          target: codeCliBaseUrl,
          changeOrigin: true,
          rewrite: path => path.slice(codeCliLocalProxy.length),
          configure: proxy => {
            proxy.on('proxyReq', (upstream, request) => {
              upstream.removeHeader('cookie');
              upstream.removeHeader('referer');
              const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '');
              const expectedMethod = request.url?.endsWith('/models') ? 'GET' : 'POST';
              if (apiKey && loopback && request.method === expectedMethod && !request.headers.authorization &&
                  request.headers['sec-fetch-site'] === 'same-origin') {
                upstream.setHeader('Authorization', `Bearer ${apiKey}`);
              }
            });
            proxy.on('proxyRes', upstream => { delete upstream.headers['set-cookie']; });
          },
        },
      },
    } : undefined,
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('highlight.js')) return 'highlight';
          },
        },
      },
    },
  };
});
