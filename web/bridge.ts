import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { ContextPayload } from '../shared/types';

export interface BridgeCallbacks {
  onPayload: (payload: ContextPayload) => void;
  onThemeChange: (theme: 'light' | 'dark') => void;
  onCapabilities: (caps: { canMessage: boolean }) => void;
}

export class ContextRingBridge {
  private app: McpApp;
  private connected = false;

  constructor(private callbacks: BridgeCallbacks) {
    this.app = new McpApp({ name: 'Context Ring', version: '1.0.0' }, {});
  }

  public async init(): Promise<void> {
    this.app.ontoolresult = (result) => {
      const sc = result?.structuredContent as unknown as ContextPayload | undefined;
      if (sc && typeof sc === 'object' && 'prefs' in sc) {
        this.callbacks.onPayload(sc);
      }
    };

    this.app.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) {
        // Defer document data-theme mutation to React (respects manual light/dark overrides)
        this.callbacks.onThemeChange(ctx.theme === 'dark' ? 'dark' : 'light');
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    };

    try {
      await this.app.connect();
      this.connected = true;

      const ctx = this.app.getHostContext();
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
        this.callbacks.onThemeChange(ctx.theme === 'dark' ? 'dark' : 'light');
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }

      const caps = this.app.getHostCapabilities();
      this.callbacks.onCapabilities({
        canMessage: Boolean(caps && 'message' in caps && caps.message),
      });
    } catch {
      this.connected = false;
      this.callbacks.onCapabilities({ canMessage: false });
    }
  }

  public async callTool<T = ContextPayload>(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<T | null> {
    if (!this.connected) return null;
    try {
      const res = await this.app.callServerTool({ name, arguments: args });
      return (res?.structuredContent as unknown as T) ?? null;
    } catch {
      return null;
    }
  }

  public async sendMessage(text: string): Promise<boolean> {
    if (!this.connected) return false;
    try {
      await this.app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
      });
      return true;
    } catch {
      return false;
    }
  }
}
