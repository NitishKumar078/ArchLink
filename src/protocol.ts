/** Messages crossing the extension/webview boundary. Shared by both sides. */
import type { Category, EdgeKind } from './analyzer/types.ts';
import type { ExploredGraph, Direction } from './analyzer/query.ts';

export interface GraphStats {
  filesScanned: number;
  resolvedEdges: number;
  unresolvedEdges: number;
  undecidable: number;
  barrelChains: number;
  isMonorepo: boolean;
  monorepoReason?: string;
  analysisMs: number;
}

export interface ViewState {
  anchor: string;
  /** Nodes the user has opened. The anchor is always implicitly expanded. */
  expanded: string[];
  direction: Direction;
  /** Hidden categories; empty means show everything. */
  hidden: Category[];
}

/**
 * What the editor knows about a file, collapsed to the two states a graph can
 * usefully show: it changed, or it is not in the last commit at all.
 */
export type FileStatus = 'modified' | 'new';

/** One end of an import relationship, for an expanded node's inspector. */
export interface NeighbourRef {
  /** The file at the other end; null when the specifier never resolved. */
  id: string | null;
  label: string;
  specifier: string;
  kind: EdgeKind;
  /** The import statement's position, in whichever file does the importing. */
  at: { line: number; character: number };
}

/**
 * Fetched when a node is expanded rather than shipped with the graph: most
 * nodes are never opened, and every node's full neighbour list would be a few
 * hundred KB on a real project.
 */
export interface NodeDetails {
  imports: NeighbourRef[];
  dependents: NeighbourRef[];
}

/** Extension -> webview. */
export type ToWebview =
  | { type: 'status'; text: string }
  | {
      type: 'graph';
      graph: ExploredGraph;
      state: ViewState;
      stats: GraphStats;
      /** Saved node positions for this anchor, if the user has dragged before. */
      positions: Record<string, { x: number; y: number }>;
      /** Every category present in the project, for building the filter UI. */
      availableCategories: Category[];
      /** Node ids that git or an unsaved buffer flags, by what happened. */
      status: Record<string, FileStatus>;
    }
  | { type: 'fileStatus'; status: Record<string, FileStatus> }
  | { type: 'details'; id: string; details: NodeDetails }
  | { type: 'error'; message: string };

/** Webview -> extension. */
export type FromWebview =
  | { type: 'ready' }
  | { type: 'expand'; id: string }
  | { type: 'collapse'; id: string }
  /** Expand this node and everything below it in one action. */
  | { type: 'expandBranch'; id: string }
  | { type: 'collapseAll' }
  | { type: 'requery'; state: Partial<Pick<ViewState, 'direction' | 'hidden'>> }
  | { type: 'openFile'; id: string; line?: number; character?: number }
  | { type: 'setAnchor'; id: string }
  /** Sent when a node is expanded, so its inspector can be filled. */
  | { type: 'requestDetails'; id: string }
  | { type: 'savePositions'; anchor: string; positions: Record<string, { x: number; y: number }> }
  | { type: 'reanalyze' };
