import { CanvasError, createCanvas, joinSession } from '@microsoft/copilot-sdk/extension';
import manifest from './extension.json' with { type: 'json' };
import { Diagnostic } from './diagnostic.mjs';
import { record } from './model.mjs';
import { startServer } from './server.mjs';
const panels = new Map();
const [declaration] = manifest.canvases;
const title = 'Usage';
await joinSession({
    canvases: { definitions: [createCanvas({
                ...declaration,
                actions: declaration.actions.map(action => ({
                    ...action,
                    async handler({ instanceId, sessionId, session }) {
                        const panel = await panels.get(instanceId);
                        if (!panel?.diagnostic.matches(session, sessionId))
                            throw new CanvasError('CONTEXT_CHANGED', 'Rouvrez le diagnostic.');
                        await panel.diagnostic.verify(session);
                        return panel.diagnostic.report();
                    },
                })),
                async open({ instanceId, sessionId, session, input }) {
                    const mode = record(input)?.mode === 'fixture' ? 'fixture' : 'real';
                    const existing = panels.get(instanceId);
                    if (existing) {
                        const panel = await existing;
                        if (panel.diagnostic.matches(session, sessionId) && panel.diagnostic.mode === mode) {
                            return { title, url: panel.url };
                        }
                        panels.delete(instanceId);
                        await panel.close();
                    }
                    if (typeof session?.sessionId !== 'string' || session.sessionId !== sessionId) {
                        throw new CanvasError('CONTEXT_CHANGED', 'Session Desktop non identifiable.');
                    }
                    const pending = startServer(new Diagnostic(mode, session, sessionId));
                    panels.set(instanceId, pending);
                    try {
                        const panel = await pending;
                        return { title, url: panel.url };
                    }
                    catch {
                        if (panels.get(instanceId) === pending)
                            panels.delete(instanceId);
                        throw new CanvasError('LOCAL_SERVER', 'Impossible de démarrer le serveur local.');
                    }
                },
                async onClose({ instanceId, sessionId, session }) {
                    const pending = panels.get(instanceId);
                    const panel = await pending;
                    if (!panel?.diagnostic.matches(session, sessionId) || panels.get(instanceId) !== pending)
                        return;
                    panels.delete(instanceId);
                    try {
                        await panel.close();
                    }
                    catch {
                        throw new CanvasError('CLEANUP_FAILED', 'Échec de la libération du diagnostic.');
                    }
                },
            })] },
});
