import { useState } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { styleFor } from './theme.ts';
import type { Category } from '../analyzer/types.ts';
import type { ExportSignature } from '../analyzer/parse.ts';
import type { NodeDetails, NeighbourRef, FileStatus } from '../protocol.ts';

export interface FileNodeData {
  label: string;
  path: string;
  category: Category;
  isAnchor: boolean;
  routePath?: string;
  directive?: 'use client' | 'use server';
  dimmed: boolean;
  unresolved?: boolean;
  /** What the editor reports about this file, when it reports anything. */
  status?: FileStatus;
  /** What each export takes and returns. Absent for files with no exports. */
  signatures?: ExportSignature[];
  /** Neighbour lists, once the extension has answered for this node. */
  details?: NodeDetails;
  /** Just appeared on screen - plays the entrance once. */
  entering?: boolean;
  /** Milliseconds to hold the entrance back, so a first load cascades. */
  enterDelay?: number;
  /** Distance from the anchor, which is what that cascade is ordered by. */
  hops?: number;
  /** Neighbours not on screen. 0 means this node is a true leaf. */
  collapsed: number;
  isExpanded: boolean;
  onExpand: (id: string) => void;
  onCollapse: (id: string) => void;
  onExpandBranch: (id: string) => void;
  onReveal: (id: string, line: number, character: number) => void;
  onFocus: (id: string) => void;
  onRequestDetails: (id: string) => void;
}

const KIND_GLYPH: Record<ExportSignature['kind'], string> = {
  component: '▣',
  hook: '⚓',
  function: 'ƒ',
  class: '⬢',
  const: '◆',
  type: 'Ŧ',
};

const CALLABLE = new Set<ExportSignature['kind']>(['component', 'hook', 'function']);

/**
 * Git's own single-letter vocabulary, so a badge means here what it means in
 * the explorer two panes over.
 */
const STATUS: Record<FileStatus, { letter: string; label: string }> = {
  modified: {
    letter: 'M',
    label: 'Modified — changed since the last commit, or not yet saved',
  },
  new: { letter: 'A', label: 'New — not in the last commit' },
};

type Tab = 'exports' | 'imports' | 'dependents';

/** Short marker for the import kinds that are not a plain value import. */
function kindTag(kind: NeighbourRef['kind']): string | null {
  switch (kind) {
    case 'imports-type': return 'type';
    case 'dynamic-imports': return 'dynamic';
    case 'reexports': return 're-export';
    case 'requires': return 'require';
    default: return null;
  }
}

/**
 * One export, written the way TypeScript writes it.
 *
 * `name(ParamType): ReturnType` with members indented underneath - the
 * indentation is the structure, so the panel needs no labels above it.
 */
function Signature({ sig, onReveal }: { sig: ExportSignature; onReveal: () => void }) {
  const params = !CALLABLE.has(sig.kind)
    ? null
    : sig.propsType ? `(${sig.propsType})`
    : sig.props.length ? '(…)'
    : '()';

  return (
    <div className={`sig sig--${sig.kind}`}>
      <button className="sig__head" onClick={onReveal} title={`Go to ${sig.name}`}>
        <span className="sig__glyph" aria-hidden="true">{KIND_GLYPH[sig.kind]}</span>
        <span className="sig__sign">
          <span className="sig__name">{sig.name}</span>
          {params ? <span className="sig__params">{params}</span> : null}
        </span>
        {sig.returns ? <span className="sig__ret">: {sig.returns}</span> : null}
      </button>

      {sig.props.length > 0 ? (
        <ul className="members">
          {sig.props.map((p) => (
            <li key={p.name}>
              <span className="member__name">{p.name}{p.optional ? '?' : ''}</span>
              {p.type ? <span className="member__type">{p.type}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function NeighbourRow({ ref: n, arrow, onOpen }: {
  ref: NeighbourRef;
  arrow: string;
  onOpen: () => void;
}) {
  const tag = kindTag(n.kind);
  return (
    <button
      className={`nb ${n.id ? '' : 'nb--unresolved'}`}
      onClick={onOpen}
      title={n.id ?? `Unresolved: ${n.specifier}`}
    >
      <span className="nb__arrow" aria-hidden="true">{arrow}</span>
      <span className="nb__name">{n.label}</span>
      {tag ? <span className="nb__tag">{tag}</span> : null}
      <span className="nb__spec">{n.specifier}</span>
    </button>
  );
}

export function FileNode({ data, selected }: NodeProps) {
  const d = data as unknown as FileNodeData;
  const [open, setOpen] = useState(false);
  // The panel shell is always mounted so its height can transition, but the
  // rows inside cost nothing until the node has actually been opened once.
  const [everOpened, setEverOpened] = useState(false);
  const [tab, setTab] = useState<Tab>('exports');

  const s = styleFor(d.category);
  const enter = d.entering
    ? { animationDelay: `${d.enterDelay ?? 0}ms` } as React.CSSProperties
    : undefined;

  if (d.unresolved) {
    return (
      <div
        className="nodecard nodecard--unresolved"
        style={{ ...enter }}
        data-entering={d.entering ? '' : undefined}
        title={`Could not resolve: ${d.label}`}
      >
        <div className="nodecard__head">
          <Handle type="target" position={Position.Left} />
          <span className="nodecard__glyph" aria-hidden="true">?</span>
          <span className="nodecard__title">{d.label}</span>
        </div>
      </div>
    );
  }

  const canExpand = d.collapsed > 0;
  const canCollapse = d.isExpanded && !d.isAnchor;
  const sigs = d.signatures ?? [];
  const imports = d.details?.imports;
  const dependents = d.details?.dependents;

  const classes = [
    'nodecard',
    `nodecard--${s.shape}`,
    open ? 'nodecard--open' : '',
    d.isAnchor ? 'nodecard--anchor' : '',
    selected ? 'nodecard--selected' : '',
    d.dimmed ? 'nodecard--dimmed' : '',
    // A second channel on top of the category colour, never a replacement for
    // it: a modified route is still a route, and must still look like one.
    d.status ? `nodecard--dirty nodecard--${d.status}` : '',
  ].filter(Boolean).join(' ');

  // Controls sit inside the card, so their clicks must not reach the card's
  // own click handler (which opens the file).
  const stop = (e: React.MouseEvent) => { e.stopPropagation(); e.preventDefault(); };

  const toggle = (e: React.MouseEvent) => {
    stop(e);
    if (!open) {
      setEverOpened(true);
      if (!d.details) d.onRequestDetails(d.path);
    }
    setOpen((v) => !v);
  };

  // Where the file lives beats what kind it is: the category is already in the
  // icon, the colour and the legend, so repeating it turns every subtitle into
  // the word "Module". The last two directory segments place it instead.
  const dir = d.path.slice(0, d.path.lastIndexOf('/'));
  const subtitle = d.routePath ?? (dir ? dir.split('/').slice(-2).join('/') : s.label);

  const count = (n: number | undefined) =>
    n === undefined ? null : <span className="tab__count">{n}</span>;

  return (
    <div
      className={classes}
      style={{ '--cat': s.color, ...enter } as React.CSSProperties}
      data-entering={d.entering ? '' : undefined}
    >
      <div
        className="nodecard__head"
        title={`${d.path}\n${s.label}${d.status ? `\n${STATUS[d.status].label}` : ''}${
          canExpand ? `\n${d.collapsed} more hidden - click + to expand` : ''
        }`}
      >
        <Handle type="target" position={Position.Left} />
        <span className="nodecard__icon" aria-hidden="true">
          {s.icon}
          {d.status ? (
            <span className="nodecard__badge" aria-hidden="true">
              {STATUS[d.status].letter}
            </span>
          ) : null}
        </span>
        {d.status ? <span className="sr-only">{STATUS[d.status].label}</span> : null}

        <span className="nodecard__text">
          <span className="nodecard__title">{d.label}</span>
          <span className="nodecard__sub">{subtitle}</span>
        </span>

        {d.directive ? (
          <span className="nodecard__flag" title={d.directive}>
            {d.directive === 'use client' ? 'C' : 'S'}
          </span>
        ) : null}

        {canExpand ? (
          <button
            className="nodecard__grow"
            title={`Expand ${d.collapsed} hidden · shift-click to expand the whole branch`}
            aria-label={`Expand ${d.collapsed} hidden dependencies`}
            onMouseDown={stop}
            onClick={(e) => {
              stop(e);
              if (e.shiftKey) d.onExpandBranch(d.path);
              else d.onExpand(d.path);
            }}
          >
            +{d.collapsed}
          </button>
        ) : canCollapse ? (
          <button
            className="nodecard__grow nodecard__grow--close"
            title="Collapse this branch"
            aria-label="Collapse this branch"
            onMouseDown={stop}
            onClick={(e) => { stop(e); d.onCollapse(d.path); }}
          >
            −
          </button>
        ) : null}

        <button
          className="nodecard__toggle"
          aria-expanded={open}
          aria-label={open ? 'Collapse this node' : 'Inspect this file'}
          title={open ? 'Collapse' : 'Inspect exports, imports and dependents'}
          onMouseDown={stop}
          onClick={toggle}
        >
          <svg viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1.5 5 4.5 9 1.5" /></svg>
        </button>

        <Handle type="source" position={Position.Right} />
      </div>

      {/* In flow, so the card itself grows rather than a panel hanging off it.
          Neighbours keep their positions; this one just takes more room. */}
      <div className="panel">
        <div className="panel__clip">
          {everOpened ? (
            <div className="panel__inner nodrag nowheel" onMouseDown={stop} onClick={stop}>
              <div className="tabs" role="tablist">
                <button
                  role="tab" aria-selected={tab === 'exports'}
                  className={tab === 'exports' ? 'on' : ''}
                  onClick={() => setTab('exports')}
                >
                  Exports {count(sigs.length)}
                </button>
                <button
                  role="tab" aria-selected={tab === 'imports'}
                  className={tab === 'imports' ? 'on' : ''}
                  onClick={() => setTab('imports')}
                >
                  Imports {count(imports?.length)}
                </button>
                <button
                  role="tab" aria-selected={tab === 'dependents'}
                  className={tab === 'dependents' ? 'on' : ''}
                  onClick={() => setTab('dependents')}
                >
                  Used by {count(dependents?.length)}
                </button>
              </div>

              <div className="panel__body">
                {tab === 'exports' ? (
                  sigs.length === 0 ? (
                    <p className="empty">This file exports nothing.</p>
                  ) : sigs.map((sig) => (
                    <Signature
                      key={`${sig.kind}:${sig.name}`}
                      sig={sig}
                      onReveal={() => d.onReveal(d.path, sig.at.line, sig.at.character)}
                    />
                  ))
                ) : tab === 'imports' ? (
                  !imports ? <p className="empty">Reading imports…</p>
                  : imports.length === 0 ? (
                      // "0 imports" would read as a lie on a file whose first
                      // line is an import - external packages are not nodes.
                      <p className="empty">No imports from inside this project. External packages aren&rsquo;t graphed.</p>
                    )
                  : imports.map((n, i) => (
                      <NeighbourRow
                        key={`${n.id ?? n.specifier}-${n.at.line}-${i}`}
                        ref={n}
                        arrow="→"
                        // The import statement lives in this file, so that is
                        // where clicking should land.
                        onOpen={() => d.onReveal(d.path, n.at.line, n.at.character)}
                      />
                    ))
                ) : (
                  !dependents ? <p className="empty">Reading dependents…</p>
                  : dependents.length === 0 ? <p className="empty">Nothing in the project imports this file.</p>
                  : dependents.map((n, i) => (
                      <NeighbourRow
                        key={`${n.id ?? n.specifier}-${n.at.line}-${i}`}
                        ref={n}
                        arrow="←"
                        // Here the statement lives in the *other* file.
                        onOpen={() => n.id && d.onReveal(n.id, n.at.line, n.at.character)}
                      />
                    ))
                )}
              </div>

              <div className="panel__foot">
                <button onClick={() => d.onReveal(d.path, 1, 0)}>Open file</button>
                <button
                  className="primary"
                  title="Re-centre the graph on this file"
                  onClick={() => d.onFocus(d.path)}
                >
                  Focus here
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
