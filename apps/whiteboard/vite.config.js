import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
function mcpServerControlPlugin() {
    let mcpProcess = null;
    const cleanup = () => {
        if (mcpProcess && mcpProcess.pid) {
            try {
                if (process.platform !== 'win32') {
                    process.kill(-mcpProcess.pid, 'SIGTERM');
                }
                else {
                    mcpProcess.kill();
                }
            }
            catch {
                try {
                    mcpProcess.kill();
                }
                catch {
                    /* ignore */
                }
            }
            mcpProcess = null;
        }
    };
    process.on('exit', cleanup);
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
    return {
        name: 'mcp-server-control',
        configureServer(server) {
            server.middlewares.use((req, res, next) => {
                if (req.url === '/api/mcp/start' && req.method === 'POST') {
                    if (mcpProcess && !mcpProcess.killed) {
                        res.statusCode = 200;
                        res.setHeader('Content-Type', 'application/json');
                        res.end(JSON.stringify({ ok: true, message: 'Already running', pid: mcpProcess.pid }));
                        return;
                    }
                    try {
                        const __dirname = path.dirname(fileURLToPath(import.meta.url));
                        const repoRoot = path.resolve(__dirname, '../..');
                        mcpProcess = spawn('pnpm', ['--filter', '@agentic-whiteboard/mcp', 'dev'], {
                            cwd: repoRoot,
                            env: { ...process.env },
                            detached: process.platform !== 'win32',
                            stdio: 'inherit',
                        });
                        mcpProcess.on('exit', () => {
                            mcpProcess = null;
                        });
                        res.statusCode = 200;
                        res.setHeader('Content-Type', 'application/json');
                        res.end(JSON.stringify({ ok: true, message: 'Started', pid: mcpProcess.pid }));
                    }
                    catch (err) {
                        const error = err instanceof Error ? err.message : String(err);
                        res.statusCode = 500;
                        res.setHeader('Content-Type', 'application/json');
                        res.end(JSON.stringify({ ok: false, error }));
                    }
                    return;
                }
                if (req.url === '/api/mcp/stop' && req.method === 'POST') {
                    cleanup();
                    res.statusCode = 200;
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify({ ok: true, message: 'Stopped' }));
                    return;
                }
                if (req.url === '/api/mcp/process' && req.method === 'GET') {
                    res.statusCode = 200;
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify({
                        running: Boolean(mcpProcess && !mcpProcess.killed),
                        pid: mcpProcess?.pid,
                    }));
                    return;
                }
                next();
            });
        },
    };
}
/**
 * Connection hints for the Firebase endpoints every board open uses, so their TLS setup happens
 * while the bundle loads instead of on the open's critical path: Auth restores the signed-in user
 * (identitytoolkit, securetoken when the ID token expired), then Firestore and Storage read the
 * board. Auth, Storage and Firestore's REST calls are CORS requests without credentials
 * (`crossorigin`); Firestore's WebChannel gets a hint for both connection pools. The Realtime
 * Database is a WebSocket: only its DNS lookup is hinted. Not added for emulator builds.
 */
function firebasePreconnectPlugin() {
    // The env Vite loaded for the app (its envDir and mode), as import.meta.env sees it.
    let env = {};
    return {
        name: 'firebase-preconnect',
        configResolved(config) {
            env = config.env;
        },
        transformIndexHtml() {
            const projectId = env.VITE_FIREBASE_PROJECT_ID?.trim();
            if (!projectId || env.VITE_USE_FIREBASE_EMULATOR === 'true')
                return [];
            const preconnect = (href, crossorigin) => ({
                tag: 'link',
                attrs: { rel: 'preconnect', href, ...(crossorigin ? { crossorigin: '' } : {}) },
                injectTo: 'head-prepend',
            });
            const databaseUrl = env.VITE_FIREBASE_DATABASE_URL?.trim() || `https://${projectId}-default-rtdb.firebaseio.com`;
            return [
                preconnect('https://identitytoolkit.googleapis.com', true),
                preconnect('https://securetoken.googleapis.com', true),
                preconnect('https://firestore.googleapis.com', true),
                preconnect('https://firestore.googleapis.com', false),
                preconnect('https://firebasestorage.googleapis.com', true),
                { tag: 'link', attrs: { rel: 'dns-prefetch', href: new URL(databaseUrl).origin }, injectTo: 'head-prepend' },
            ];
        },
    };
}
/**
 * First paint never waits for the app's JavaScript: index.html paints its loading screen (and the
 * workspace page's static header), and the built entry `<script type="module">` becomes a
 * `modulepreload` (fetched at once) plus a starter that runs it once the first contentful paint happened. A module
 * script found by the parser often runs before Chrome paints anything, which would put the whole
 * bundle on the path to first paint. The stylesheet stays in `<head>`, so the app never renders
 * unstyled. Build only: the dev server serves modules straight from source.
 */
function paintBeforeScriptsPlugin() {
    return {
        name: 'paint-before-scripts',
        apply: 'build',
        transformIndexHtml: {
            order: 'post',
            handler(html) {
                const entry = /<script type="module" crossorigin src="([^"]+)"><\/script>/.exec(html);
                if (!entry)
                    return html;
                const starter = `;(function(){function afterPaint(cb){var done=0;function run(){if(!done){done=1;cb()}}if(document.visibilityState==='hidden')return run();try{new PerformanceObserver(function(l,o){if(l.getEntriesByName('first-contentful-paint').length){o.disconnect();setTimeout(run)}}).observe({type:'paint',buffered:true})}catch(e){}setTimeout(run,1500)}afterPaint(function(){var s=document.createElement('script');s.type='module';s.crossOrigin='';s.src=${JSON.stringify(entry[1])};document.head.appendChild(s)})})()`;
                return html
                    .replace(entry[0], `<link rel="modulepreload" crossorigin href="${entry[1]}">`)
                    .replace('</body>', `  <script>${starter}</script>\n  </body>`);
            },
        },
    };
}

/**
 * The editor route chunk and its imports are not part of the app shell. A board URL starts
 * fetching them once the first contentful paint happened (`modulepreload`, so they never hold up first paint); any other page prefetches them at idle priority
 * after it loaded, so opening a board later only has to evaluate them.
 */
function editorChunkHintsPlugin() {
    return {
        name: 'editor-chunk-hints',
        apply: 'build',
        transformIndexHtml: {
            order: 'post',
            handler(html, ctx) {
                const bundle = ctx.bundle;
                if (!bundle)
                    return html;
                const chunks = Object.values(bundle).filter((item) => item.type === 'chunk');
                const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
                const entry = chunks.find((chunk) => chunk.isEntry);
                const editor = chunks.find((chunk) => chunk.facadeModuleId?.replaceAll('\\', '/').endsWith('/src/routes/board-editor.tsx'));
                if (!entry || !editor)
                    return html;
                const collect = (fileName, into) => {
                    if (into.has(fileName))
                        return;
                    into.add(fileName);
                    for (const next of byFile.get(fileName)?.imports ?? [])
                        collect(next, into);
                };
                const shell = new Set();
                collect(entry.fileName, shell);
                const needed = new Set();
                collect(editor.fileName, needed);
                const files = [...needed].filter((file) => !shell.has(file)).map((file) => `/${file}`);
                const script = `;(function(){function afterPaint(cb){var done=0;function run(){if(!done){done=1;cb()}}if(document.visibilityState==='hidden')return run();try{new PerformanceObserver(function(l,o){if(l.getEntriesByName('first-contentful-paint').length){o.disconnect();setTimeout(run)}}).observe({type:'paint',buffered:true})}catch(e){}setTimeout(run,1500)}var f=${JSON.stringify(files)};function add(rel){f.forEach(function(h){var l=document.createElement('link');l.rel=rel;l.href=h;l.crossOrigin='';document.head.appendChild(l)})}if(location.pathname.indexOf('/boards/')===0)afterPaint(function(){add('modulepreload')});else addEventListener('load',function(){(window.requestIdleCallback||setTimeout)(function(){add('prefetch')})})})()`;
                return html.replace('</head>', `  <script>${script}</script>\n  </head>`);
            },
        },
    };
}
export default defineConfig(({ mode }) => {
    const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
    if (mode === 'production') {
        const required = [
            'VITE_FIREBASE_API_KEY',
            'VITE_FIREBASE_AUTH_DOMAIN',
            'VITE_FIREBASE_PROJECT_ID',
            'VITE_FIREBASE_APP_ID',
        ];
        const missing = required.filter((key) => !env[key]?.trim());
        if (missing.length) {
            throw new Error(`Production build is missing Firebase configuration: ${missing.join(', ')}`);
        }
    }
    return { plugins: [mcpServerControlPlugin(), firebasePreconnectPlugin(), paintBeforeScriptsPlugin(), editorChunkHintsPlugin()] };
});
