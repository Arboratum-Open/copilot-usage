declare module '@microsoft/copilot-sdk/extension' {
    export interface Session {
        readonly sessionId: string;
        readonly rpc: {
            quota?: { get?(): Promise<unknown>; refresh?(): Promise<unknown> };
            usage?: { getMetrics?(): Promise<unknown> };
            metadata?: { contextInfo?(options: { promptTokenLimit: number; outputTokenLimit: number; resolveOutputTokenLimit: false }): Promise<unknown> };
            model?: { getCurrent?(): Promise<unknown> };
            gitHubAuth?: { getStatus?(): Promise<unknown> };
            account?: { getActive?(): Promise<unknown> };
        };
        on?(type: 'session.quota_observation', listener: (event: unknown) => void): () => void;
    }

    interface Context {
        session: Session;
        sessionId: string;
        instanceId: string;
        input?: unknown;
    }

    interface Canvas {
        id: string;
        displayName: string;
        description: string;
        inputSchema?: unknown;
        actions: { name: string; description: string; handler(ctx: Context): Promise<unknown> }[];
        open(ctx: Context): Promise<{ title: string; url: string }>;
        onClose(ctx: Context): Promise<void>;
    }

    export class CanvasError extends Error {
        constructor(code: string, message: string);
    }
    export function createCanvas(canvas: Canvas): unknown;
    export function joinSession(config: { canvases: { definitions: unknown[] } }): Promise<Session>;
}
