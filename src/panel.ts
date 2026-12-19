import * as vscode from 'vscode';
import * as path from 'node:path';
import { analyze } from './analyzer/index.ts';
import { explore, branchFrom, type Direction } from './analyzer/query.ts';
import type { Graph, Category } from './analyzer/types.ts';
import type {
  FromWebview, ToWebview, ViewState, GraphStats, NeighbourRef, FileStatus,
} from './protocol.ts';

const POSITIONS_KEY = 'archlink.positions.v1';

/**
 * Values from the git extension's own Status enum - only the ones that mean
 * "this file is not in the last commit". Everything else we track is an edit
 * to a file git already knows about.
 */
const GIT_STATUS_NEW = new Set([
  1, // INDEX_ADDED
  7, // UNTRACKED
  9, // INTENT_TO_ADD
]);

/** The slice of the built-in git extension's API we actually use. */
interface GitChange {
  uri: vscode.Uri;
  status: number;
}
interface GitRepo {
  state: {
    workingTreeChanges: GitChange[];
    indexChanges: GitChange[];
    /** Split out by newer VS Code; older ones leave these in the working tree. */
    untrackedChanges?: GitChange[];
    onDidChange: vscode.Event<void>;
  };
}
interface GitApi {
  repositories: GitRepo[];
  onDidOpenRepository: vscode.Event<GitRepo>;
}

/** Ceiling for one "expand everything below" action, and for the view overall. */
const BRANCH_LIMIT = 400;

export class GraphPanel {
  private static current: GraphPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly context: vscode.ExtensionContext;
  private readonly disposables: vscode.Disposable[] = [];

  private graph: Graph | undefined;
  private analysisMs = 0;
  private state: ViewState = { anchor: '', expanded: [], direction: 'out', hidden: [] };
  /** Set once the webview says it is listening, so we never post into the void. */
  private ready = false;
  private pendingAnalysis: Promise<void> | undefined;
  /** Node ids with unsaved or uncommitted edits, and what kind. */
  private status = new Map<string, FileStatus>();
  private git: GitApi | undefined;
  private modifiedTimer: ReturnType<typeof setTimeout> | undefined;

  static show(context: vscode.ExtensionContext, anchorFsPath?: string): void {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (GraphPanel.current) {
      GraphPanel.current.panel.reveal(column);
      if (anchorFsPath) void GraphPanel.current.setAnchorFromFsPath(anchorFsPath);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'archlink.graph',
      'Project Relationships',
      column,
      {
        enableScripts: true,
        // Restricted to our bundle output; nothing else on disk is reachable.
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'out')],
        retainContextWhenHidden: true,
      },
    );

    GraphPanel.current = new GraphPanel(panel, context, anchorFsPath);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    anchorFsPath?: string,
  ) {
    this.panel = panel;
    this.context = context;

    this.panel.webview.html = this.html();
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      (m: FromWebview) => void this.onMessage(m),
      null,
      this.disposables,
    );

    this.watchModified();
    void this.analyzeAndSend(anchorFsPath);
  }

  // ------------------------------------------------------- modified tracking

  /**
   * "Modified" means both halves of what the editor itself shows: unsaved
   * buffers, and files git reports as changed. Either one is a reason to look
   * at a node twice, and showing only one of them would be the confusing half.
   */
  private watchModified(): void {
    const bump = (): void => {
      clearTimeout(this.modifiedTimer);
      // Typing fires per keystroke; only the dirty *flag* matters, so coalesce.
      this.modifiedTimer = setTimeout(() => this.refreshStatus(), 250);
    };

    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument(bump),
      vscode.workspace.onDidSaveTextDocument(bump),
      vscode.workspace.onDidCloseTextDocument(bump),
      new vscode.Disposable(() => clearTimeout(this.modifiedTimer)),
    );

    // The built-in git extension already computes working-tree status; there is
    // no reason for us to shell out to git and keep a second answer.
    const ext = vscode.extensions.getExtension<{ getAPI(v: 1): GitApi }>('vscode.git');
    void ext?.activate().then((api) => {
      this.git = api.getAPI(1);
      const listen = (repo: GitRepo) =>
        this.disposables.push(repo.state.onDidChange(() => bump()));
      this.git.repositories.forEach(listen);
      this.disposables.push(this.git.onDidOpenRepository((r) => { listen(r); bump(); }));
      bump();
    }, () => undefined);
  }

  private refreshStatus(): void {
    const graph = this.graph;
    if (!graph) return;

    const next = new Map<string, FileStatus>();
    const add = (fsPath: string, status: FileStatus): void => {
      const rel = path.relative(graph.root, fsPath).split(path.sep).join('/');
      if (!rel || rel.startsWith('..') || !graph.nodes.has(rel)) return;
      // A file git has never seen stays new even once it is also edited, so
      // `new` always wins over a later `modified` for the same file.
      if (status === 'new' || !next.has(rel)) next.set(rel, status);
    };

    for (const repo of this.git?.repositories ?? []) {
      const st = repo.state;
      for (const c of [...st.workingTreeChanges, ...st.indexChanges]) {
        add(c.uri.fsPath, GIT_STATUS_NEW.has(c.status) ? 'new' : 'modified');
      }
      for (const c of st.untrackedChanges ?? []) add(c.uri.fsPath, 'new');
    }
    // An unsaved buffer is a change git cannot see yet.
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.isDirty) add(doc.uri.fsPath, 'modified');
    }

    if (
      next.size === this.status.size &&
      [...next].every(([id, st]) => this.status.get(id) === st)
    ) {
      return;
    }
    this.status = next;
    if (this.ready) {
      this.post({ type: 'fileStatus', status: Object.fromEntries(next) });
    }
  }

  // ---------------------------------------------------------------- messaging

  private post(msg: ToWebview): void {
    void this.panel.webview.postMessage(msg);
  }

  private async onMessage(msg: FromWebview): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        // The analysis may have finished before the webview mounted.
        await this.pendingAnalysis;
        if (this.graph) this.send();
        break;

      case 'requery':
        this.state = { ...this.state, ...msg.state };
        this.send();
        break;

      case 'expand':
        this.state = { ...this.state, expanded: [...new Set([...this.state.expanded, msg.id])] };
        this.send();
        break;

      case 'collapse':
        // Nodes reachable only through this one disappear on their own, since
        // explore() walks exclusively through expanded nodes.
        this.state = {
          ...this.state,
          expanded: this.state.expanded.filter((id) => id !== msg.id),
        };
        this.send();
        break;

      case 'expandBranch': {
        if (!this.graph) break;
        const branch = branchFrom(
          this.graph,
          msg.id,
          this.state.direction,
          this.visibleCategories(),
          BRANCH_LIMIT,
        );
        this.state = {
          ...this.state,
          expanded: [...new Set([...this.state.expanded, ...branch])],
        };
        this.send();
        break;
      }

      case 'collapseAll':
        this.state = { ...this.state, expanded: [] };
        this.send();
        break;

      case 'setAnchor':
        // A new anchor starts a fresh exploration rather than inheriting the
        // previous one's opened branches, which would rarely make sense.
        this.state = { ...this.state, anchor: msg.id, expanded: [] };
        this.send();
        break;

      case 'requestDetails': {
        const graph = this.graph;
        if (!graph) break;
        const imports: NeighbourRef[] = [];
        const dependents: NeighbourRef[] = [];
        const seen = new Set<string>();

        for (const e of graph.edges) {
          const out = e.from === msg.id;
          if (!out && e.to !== msg.id) continue;
          const other = out ? e.to : e.from;
          // The same specifier can appear twice (two bindings, one target);
          // the line is what makes an occurrence distinct.
          const key = `${out}|${other}|${e.at.line}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const ref: NeighbourRef = {
            id: other,
            label: (other && graph.nodes.get(other)?.label) || e.specifier,
            specifier: e.specifier,
            kind: e.kind,
            at: e.at,
          };
          (out ? imports : dependents).push(ref);
        }
        this.post({ type: 'details', id: msg.id, details: { imports, dependents } });
        break;
      }

      case 'openFile':
        await this.openFile(msg.id, msg.line, msg.character);
        break;

      case 'savePositions': {
        const all = this.context.workspaceState.get<Record<string, unknown>>(POSITIONS_KEY) ?? {};
        all[msg.anchor] = msg.positions;
        await this.context.workspaceState.update(POSITIONS_KEY, all);
        break;
      }

      case 'reanalyze':
        this.graph = undefined;
        this.post({ type: 'status', text: 'Re-analyzing workspace...' });
        await this.analyzeAndSend(undefined, this.state.anchor);
        break;
    }
  }

  // ---------------------------------------------------------------- analysis

  private async analyzeAndSend(anchorFsPath?: string, keepAnchor?: string): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      this.post({ type: 'error', message: 'No folder is open, so there is nothing to analyze.' });
      return;
    }

    this.pendingAnalysis = (async () => {
      try {
        const started = Date.now();
        const graph = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Window,
            title: 'Analyzing project relationships',
          },
          async () => {
            // Yield so the progress indicator paints before the scan blocks.
            await new Promise((r) => setTimeout(r, 0));
            return analyze(folder.uri.fsPath);
          },
        );
        this.analysisMs = Date.now() - started;
        this.graph = graph;

        this.state.anchor =
          (keepAnchor && graph.nodes.has(keepAnchor) ? keepAnchor : undefined) ??
          this.pickAnchor(graph, anchorFsPath);

        this.status.clear();
        this.refreshStatus();
        if (this.ready) this.send();
      } catch (err) {
        const message = err instanceof Error ? `${err.message}\n\n${err.stack ?? ''}` : String(err);
        this.post({ type: 'error', message });
      }
    })();

    await this.pendingAnalysis;
  }

  /** Prefer the file the user invoked us on, then the active editor, then a route. */
  private pickAnchor(graph: Graph, anchorFsPath?: string): string {
    const toId = (fsPath: string): string | undefined => {
      const id = path.relative(graph.root, fsPath).split(path.sep).join('/');
      return graph.nodes.has(id) ? id : undefined;
    };

    if (anchorFsPath) {
      const id = toId(anchorFsPath);
      if (id) return id;
    }
    const active = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (active) {
      const id = toId(active);
      if (id) return id;
    }
    // Fall back to the most-depended-upon route, which is the most useful
    // orientation point in an unfamiliar codebase.
    const routes = [...graph.nodes.values()].filter((n) => n.category === 'route');
    const pool = routes.length > 0 ? routes : [...graph.nodes.values()];
    let best = pool[0]?.id ?? '';
    let bestCount = -1;
    for (const n of pool) {
      const c = graph.dependents.get(n.id)?.size ?? 0;
      if (c > bestCount) { bestCount = c; best = n.id; }
    }
    return best;
  }

  private async setAnchorFromFsPath(fsPath: string): Promise<void> {
    if (!this.graph) return;
    const id = path.relative(this.graph.root, fsPath).split(path.sep).join('/');
    if (this.graph.nodes.has(id)) {
      this.state = { ...this.state, anchor: id, expanded: [] };
      this.send();
    }
  }

  private send(): void {
    const graph = this.graph;
    if (!graph) return;

    const explored = explore(graph, {
      anchor: this.state.anchor,
      expanded: new Set(this.state.expanded),
      direction: this.state.direction as Direction,
      categories: this.visibleCategories(),
      maxNodes: BRANCH_LIMIT,
    });

    const d = graph.diagnostics;
    const stats: GraphStats = {
      filesScanned: d.filesScanned,
      resolvedEdges: graph.edges.filter((e) => e.to !== null).length,
      unresolvedEdges: graph.edges.filter((e) => e.to === null && !e.unanalyzable).length,
      undecidable: d.unanalyzableImports,
      barrelChains: d.barrelResolved,
      isMonorepo: d.isMonorepo,
      monorepoReason: d.monorepoReason,
      analysisMs: this.analysisMs,
    };

    const saved = this.context.workspaceState.get<Record<string, Record<string, { x: number; y: number }>>>(
      POSITIONS_KEY,
    ) ?? {};

    const present = new Set<Category>([...graph.nodes.values()].map((n) => n.category));

    this.post({
      type: 'graph',
      graph: explored,
      state: this.state,
      stats,
      positions: saved[this.state.anchor] ?? {},
      availableCategories: [...present].sort(),
      status: Object.fromEntries(this.status),
    });
  }

  /** Categories still switched on, or undefined when nothing is filtered out. */
  private visibleCategories(): Set<Category> | undefined {
    const hidden = new Set(this.state.hidden);
    if (hidden.size === 0 || !this.graph) return undefined;
    return new Set<Category>(
      [...this.graph.nodes.values()].map((n) => n.category).filter((c) => !hidden.has(c)),
    );
  }

  private async openFile(id: string, line?: number, character?: number): Promise<void> {
    if (!this.graph) return;
    const uri = vscode.Uri.file(path.join(this.graph.root, id));
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc, {
        preview: true,
        viewColumn: vscode.ViewColumn.One,
        preserveFocus: true,
      });
      if (line !== undefined) {
        // Analyzer lines are 1-based; VS Code positions are 0-based.
        const pos = new vscode.Position(Math.max(0, line - 1), character ?? 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(
          new vscode.Range(pos, pos),
          vscode.TextEditorRevealType.InCenterIfOutsideViewport,
        );
      }
    } catch {
      void vscode.window.showWarningMessage(`Could not open ${id}`);
    }
  }

  // ---------------------------------------------------------------- html/CSP

  private html(): string {
    const w = this.panel.webview;
    const uri = (f: string) =>
      w.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'out', f));

    // A fresh nonce per load; the only script allowed to run is our bundle.
    const nonce = Array.from({ length: 32 }, () =>
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[
        Math.floor(Math.random() * 62)
      ],
    ).join('');

    // style-src needs 'unsafe-inline' because React Flow positions nodes with
    // inline transform styles. Scripts stay nonce-locked and no remote origin
    // is permitted, so this does not allow script execution.
    const csp = [
      "default-src 'none'",
      `img-src ${w.cspSource} data:`,
      `font-src ${w.cspSource}`,
      `style-src ${w.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('webview.css')}">
<title>Project Relationships</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${uri('webview.js')}"></script>
</body>
</html>`;
  }

  private dispose(): void {
    GraphPanel.current = undefined;
    while (this.disposables.length) this.disposables.pop()?.dispose();
    this.panel.dispose();
  }
}
