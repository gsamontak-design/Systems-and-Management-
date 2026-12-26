import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type ReactNode,
} from 'react';
import {
  CalendarClock,
  Clock,
  GitBranch,
  Hourglass,
  Maximize2,
  Minimize2,
  Play,
  Save,
  Split,
  UserCheck,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import {
  call,
  day,
  personName,
  practising,
  saveFile,
  when,
  type ActionInfo,
  type Contact,
  type JsonSchema,
  type Page,
  type PlannedChange,
  type Workflow,
  type WorkflowResults,
} from '../api.js';
import {
  addStep,
  connect,
  describeStep,
  describeTrigger,
  disconnect,
  durationText,
  emptyDefinition,
  freshId,
  groupFrame,
  layout,
  moveGroup,
  setNotes,
  moveStep,
  newStep,
  outlets,
  problems,
  removeStep,
  runMarks,
  runSummary,
  START,
  toCanvas,
  updateStep,
  type Definition,
  type Duration,
  type Position as XY,
  type RunLogStep,
  type RunMark,
  type Step,
  type StepType,
  type Trigger,
  BRANCH_OPS,
  type BranchOp,
} from '../flow.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  Header,
  Loading,
  go,
  useAction,
  useLoad,
} from '../ui.js';
import { cheer } from '../axolotl.js';
import { ActionButton } from '../kit.js';
import { CodeEditor, SettingsForm } from './SettingsForm.js';
import { FilterRules, isSimpleFilter } from './ContactTools.js';
import { AgentPicker } from './Agents.js';
import { AppStepFields } from './AppAccounts.js';
import { PdfStepFields } from './PdfLayouts.js';
import { CheckCard, PracticeMoves } from './AutomationChecks.js';
import { FixWithAi } from './FixWithAi.js';
import { ReviewAutomation } from './ReviewAutomation.js';
import { CompareVersions } from './FlowChanges.js';
import {
  addNote,
  groupOf,
  ItemEditor,
  NOTE_TYPES,
  noteItems,
  noteOf,
  removeItem,
  StepGroup,
  type FrameItem,
  type NoteItem,
} from './FlowNotes.js';
import { StartRules } from './AutomationStart.js';
import { AutomationTabs, LookupFields } from './AutomationData.js';
import { DocumentFactsFields } from './DocumentFacts.js';
import { insertAfter, takeOut } from '../flowList.js';
import { StepList, useShowSettings } from './StepList.js';

type Can = (op: string) => boolean;

/** A step that sends words the AI wrote (core's ReviewedStep). */
interface ReviewedStep {
  nodeId: string;
  /** False when an owner lets it send without anyone reading first. */
  waits: boolean;
}

const STEP_KINDS: { type: StepType; label: string; hint: string }[] = [
  { type: 'wait', label: 'Wait', hint: 'Pause for a while' },
  { type: 'wait_until', label: 'Wait until a date', hint: 'A set day, or a date in their record' },
  { type: 'condition', label: 'If / otherwise', hint: 'Go one way or another' },
  { type: 'wait_for_event', label: 'Wait for…', hint: 'Until they open, click, reply…' },
  { type: 'branch', label: 'Choose a path', hint: 'By a value, e.g. what the AI sorted' },
  { type: 'split', label: 'A/B split', hint: 'Test two paths' },
  { type: 'approval', label: 'Ask a person', hint: 'Wait for yes or no' },
];

export function Automations({ can }: { can: Can }) {
  const list = useLoad<Workflow[]>('workflows');
  const rates = useLoad<Record<string, number>>('automationRates');
  return (
    <>
      <Header title="Automations">
        {can('createWorkflow') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              go('/automations/new');
            }}
          >
            New automation
          </button>
        ) : null}
      </Header>
      <AutomationTabs current="automations" can={can} />
      <p className="muted">
        Draw what should happen, step by step. Nothing runs until you switch an automation on.
      </p>
      {can('importWorkflow') ? <ImportFile done={list.reload} /> : null}
      {practising && can('practiceMoves') ? <PracticeMoves can={can} /> : null}
      <ErrorNote error={list.error ?? rates.error} />
      {list.data === null ? (
        list.error === null ? (
          <Loading what="automations" />
        ) : null
      ) : list.data.length === 0 ? (
        <Empty>No automations yet. Make one here, or describe it in Ask SAM.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Starts</th>
              <th>Status</th>
              <th>Went well (30 days)</th>
              <th>Changed</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((w) => (
              <tr key={w.id}>
                <td>
                  <a href={`#/automations/${w.id}`}>{w.name}</a>
                </td>
                <td>{describeTrigger((w.definition as Definition).trigger)}</td>
                <td>
                  <Badge
                    tone={w.status === 'active' ? 'good' : w.status === 'paused' ? 'warn' : 'plain'}
                  >
                    {w.status}
                  </Badge>
                </td>
                <td>{rates.data?.[w.id] === undefined ? '—' : `${String(rates.data[w.id])}%`}</td>
                <td>{day(w.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {list.data !== null && list.data.length > 0 ? (
        <WhenOneFails workflows={list.data} can={can} />
      ) : null}
    </>
  );
}

/** Brings in an automation from a file downloaded in SAM. It arrives switched off. */
function ImportFile({ done }: { done: () => void }) {
  const [made, setMade] = useState<{ workflow: Workflow; notes: string[] } | null>(null);
  const action = useAction();
  return (
    <details className="ready-made">
      <summary>Bring in an automation from a file</summary>
      <input
        type="file"
        accept=".json,application/json"
        aria-label="Automation file"
        disabled={action.busy}
        onChange={(e) => {
          const box = e.target;
          const file = box.files?.[0];
          if (file === undefined) return;
          setMade(null);
          void action
            .run(async () => {
              setMade(await call('importWorkflow', { text: await file.text() }));
              done();
            })
            .then(() => {
              // So the same file can be chosen again once what was missing is there.
              box.value = '';
            });
        }}
      />
      <ErrorNote error={action.error} />
      {made === null ? null : (
        <div role="status">
          <p>
            Added <a href={`#/automations/${made.workflow.id}`}>{made.workflow.name}</a>, switched
            off. Look it over, then switch it on.
          </p>
          <ul className="issues">
            {made.notes.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      )}
    </details>
  );
}

/** The automation to start when any other automation fails for someone. */
function WhenOneFails({ workflows, can }: { workflows: Workflow[]; can: Can }) {
  const chosen = useLoad<string | null>('errorAutomation');
  const action = useAction();
  return (
    <Card title="When an automation fails">
      <p className="muted small">
        Start another automation for that person, e.g. to tell the team. It can use{' '}
        {'{{trigger.workflowName}}'}, {'{{trigger.step}}'} and {'{{trigger.error}}'}. It never
        starts for its own failures.
      </p>
      <select
        aria-label="Automation to start when one fails"
        disabled={!can('setErrorAutomation') || action.busy}
        value={chosen.data ?? ''}
        onChange={(e) => {
          const workflowId = e.target.value;
          void action
            .run(() => call('setErrorAutomation', { workflowId }))
            .then((ok) => {
              if (ok) chosen.reload();
            });
        }}
      >
        <option value="">Do nothing</option>
        {workflows.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
            {w.status === 'active' ? '' : ' (switched off)'}
          </option>
        ))}
      </select>
      <ErrorNote error={action.error ?? chosen.error} />
    </Card>
  );
}

// ---- The canvas ------------------------------------------------------------------------

interface BoxData extends Record<string, unknown> {
  title: string;
  kind: string;
  outs: { handle: string; label: string }[];
  start: boolean;
  /** How this step went in the last run from the editor. */
  ran?: RunMark | undefined;
}
type Box = Node<BoxData, 'box'>;
type CanvasItem = Box | NoteItem | FrameItem;

const KIND_NAMES: Record<string, string> = {
  action: 'Do',
  wait: 'Wait',
  wait_until: 'Wait until',
  condition: 'If',
  wait_for_event: 'Wait for',
  split: 'Split',
  branch: 'Choose',
  approval: 'Ask',
  start: 'Start',
};

const KIND_ICONS: Record<string, LucideIcon> = {
  start: Zap,
  action: Play,
  wait: Hourglass,
  wait_until: CalendarClock,
  wait_for_event: Clock,
  condition: GitBranch,
  branch: GitBranch,
  split: Split,
  approval: UserCheck,
};

function KindIcon({ kind }: { kind: string }) {
  const Icon = KIND_ICONS[kind] ?? Play;
  return <Icon size={15} strokeWidth={2.2} />;
}

function StepBox({ data, selected }: NodeProps<Box>) {
  return (
    <div
      className={`box box-${data.kind} ${selected ? 'selected' : ''} ${data.ran === undefined ? '' : `ran-${data.ran}`}`}
    >
      {data.start ? null : <Handle type="target" position={Position.Top} />}
      <span className="box-head">
        <span className="box-icon" aria-hidden="true">
          <KindIcon kind={data.kind} />
        </span>
        <span className="box-kind">{KIND_NAMES[data.kind] ?? data.kind}</span>
      </span>
      <span className="box-title">{data.title}</span>
      {data.review === undefined ? null : (
        <span className="box-note">
          {data.review ? 'AI text: waits for your OK' : 'AI text: sent unread'}
        </span>
      )}
      <div className="box-outs">
        {data.outs.map((o, i) => (
          <span
            key={o.handle}
            className="box-out"
            style={{ left: `${String(((i + 1) / (data.outs.length + 1)) * 100)}%` }}
          >
            {data.outs.length > 1 ? <span className="box-out-label">{o.label}</span> : null}
            <Handle type="source" id={o.handle} position={Position.Bottom} />
          </span>
        ))}
      </div>
    </div>
  );
}
const NODE_TYPES = { box: StepBox, ...NOTE_TYPES };

function boxes(
  def: Definition,
  labels: Record<string, string>,
  startAt: XY,
  prev: CanvasItem[],
  ran?: Map<string, RunMark>,
  review?: ReviewedStep[],
): Box[] {
  const old = new Map(prev.map((n) => [n.id, n]));
  return toCanvas(def, startAt).nodes.map((n) => {
    const keep = old.get(n.id);
    return {
      id: n.id,
      type: 'box' as const,
      position: n.position,
      deletable: n.step !== null,
      ...(keep?.selected === true ? { selected: true } : {}),
      ...(keep?.measured === undefined ? {} : { measured: keep.measured }),
      data:
        n.step === null
          ? {
              title: describeTrigger(def.trigger),
              kind: 'start',
              outs: [{ handle: 'next', label: '' }],
              start: true,
            }
          : {
              title: describeStep(n.step, labels),
              kind: n.step.type,
              outs: outlets(n.step).map((o) => ({ handle: o.handle, label: o.label })),
              start: false,
              ran: ran?.get(n.id),
              review: review?.find((r) => r.nodeId === n.id)?.waits,
            },
    };
  });
}

function arrows(def: Definition, prev: Edge[]): Edge[] {
  const selected = new Set(prev.filter((e) => e.selected === true).map((e) => e.id));
  return toCanvas(def).edges.map((e) => ({
    id: e.id,
    source: e.source,
    sourceHandle: e.sourceHandle,
    target: e.target,
    label: e.label,
    ...(selected.has(e.id) ? { selected: true } : {}),
  }));
}

interface CanvasProps {
  def: Definition;
  labels: Record<string, string>;
  editable: boolean;
  onChange?: (change: (d: Definition) => Definition) => void;
  selected?: string | null;
  onSelect?: (id: string | null) => void;
  startAt: XY;
  onStartMoved?: (p: XY) => void;
  /** Buttons shown on the canvas, top right (Save and Run). */
  toolbar?: ReactNode | undefined;
  /** How each step went in the last run. */
  ran?: Map<string, RunMark> | undefined;
  /** The steps that send words the AI wrote. */
  review?: ReviewedStep[] | undefined;
}

function Canvas({
  def,
  labels,
  editable,
  onChange,
  onSelect,
  startAt,
  onStartMoved,
  toolbar,
  ran,
  review,
}: CanvasProps) {
  const [nodes, setNodes, onNodesChange] = useNodesState<CanvasItem>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const flow = useReactFlow();
  useEffect(() => {
    setNodes((prev) => [
      ...noteItems(def, prev),
      ...boxes(def, labels, startAt, prev, ran, review),
    ]);
    setEdges((prev) => arrows(def, prev));
  }, [def, labels, startAt, ran, review, setNodes, setEdges]);
  // Keep every step in view as steps are added or drawn, so none hide under the map.
  const count = def.nodes.length + (def.notes?.length ?? 0);
  useEffect(() => {
    const t = setTimeout(() => {
      void flow.fitView({ padding: 0.3, maxZoom: 1 });
    }, 50);
    return () => {
      clearTimeout(t);
    };
  }, [count, flow]);

  const change = (fn: (d: Definition) => Definition) => {
    if (editable) onChange?.(fn);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    const raw = e.dataTransfer.getData('application/sam-step');
    if (raw === '' || !editable) return;
    const { type, action } = JSON.parse(raw) as { type: StepType; action?: string };
    const at = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    change((d) => {
      const id = freshId(d);
      onSelect?.(id);
      return addStep(d, newStep(type, id, { x: Math.round(at.x), y: Math.round(at.y) }, action));
    });
  };

  return (
    <div
      className="canvas"
      onDrop={onDrop}
      onDragOver={(e) => {
        e.preventDefault();
      }}
    >
      <ReactFlow<CanvasItem, Edge>
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onNodesChange={(changes) => {
          for (const r of changes.getByType('remove'))
            change((d) => (r.id.includes(':') ? removeItem(d, r.id) : removeStep(d, r.id)));
          for (const s of changes.getByType('select')) if (s.selected) onSelect?.(s.id);
          onNodesChange(changes);
        }}
        onEdgesChange={(changes) => {
          for (const r of changes.getByType('remove')) {
            const [source = '', handle = ''] = r.id.split(':');
            change((d) => disconnect(d, source, handle));
          }
          onEdgesChange(changes);
        }}
        onConnect={(c) => {
          change((d) => connect(d, c.source, c.sourceHandle ?? 'next', c.target));
        }}
        onNodeDrag={(_e, node) => {
          // The steps in a frame move along with it.
          const group = node.type === 'frame' ? groupOf(node.id, def) : undefined;
          const from = group === undefined ? null : groupFrame(def, group);
          if (group === undefined || from === null) return;
          const places = layout(def);
          setNodes((prev) =>
            prev.map((n) => {
              const at = group.steps.includes(n.id) ? places.get(n.id) : undefined;
              return at === undefined
                ? n
                : {
                    ...n,
                    position: {
                      x: at.x + node.position.x - from.x,
                      y: at.y + node.position.y - from.y,
                    },
                  };
            }),
          );
        }}
        onNodeDragStop={(_e, node) => {
          const { x, y } = node.position;
          if (node.id === START) onStartMoved?.(node.position);
          else if (node.type === 'frame') {
            const group = groupOf(node.id, def);
            const from = group === undefined ? null : groupFrame(def, group);
            if (group === undefined || from === null) return;
            change((d) => moveGroup(d, group.id, { x: x - from.x, y: y - from.y }));
          } else if (node.type === 'note') {
            const note = noteOf(node.id, def);
            change((d) =>
              setNotes(
                d,
                (d.notes ?? []).map((n) =>
                  n.id === note?.id ? { ...n, ui: { x: Math.round(x), y: Math.round(y) } } : n,
                ),
              ),
            );
          } else change((d) => moveStep(d, node.id, node.position));
        }}
        onPaneClick={() => onSelect?.(null)}
        nodesDraggable={editable}
        nodesConnectable={editable}
        elementsSelectable
        deleteKeyCode={editable ? ['Backspace', 'Delete'] : null}
        fitView
        fitViewOptions={{ padding: 0.3, maxZoom: 1 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background />
        {toolbar === undefined ? null : (
          <Panel position="top-right" className="canvas-toolbar">
            {toolbar}
          </Panel>
        )}
        <Controls showInteractive={false} />
        {editable ? <MiniMap pannable zoomable style={{ width: 140, height: 90 }} /> : null}
      </ReactFlow>
    </div>
  );
}

/** A read-only picture of an automation, e.g. one the AI has drafted. */
export function FlowPreview({ definition }: { definition: unknown }) {
  const def = definition as Definition;
  return (
    <ReactFlowProvider>
      <div className="preview">
        <Canvas def={def} labels={{}} editable={false} startAt={{ x: 0, y: 0 }} />
      </div>
    </ReactFlowProvider>
  );
}

// ---- The editor ------------------------------------------------------------------------

interface Sizes {
  pal: number;
  insp: number;
}
const SIZES_KEY = 'sam-editor-sizes';
const DEFAULT_SIZES: Sizes = { pal: 200, insp: 300 };
/** Keeps a side panel between 140px and 45% of the editor. */
export function clampWidth(px: number, editorWidth: number): number {
  return Math.round(Math.min(Math.max(px, 140), Math.max(140, editorWidth * 0.45)));
}
function savedSizes(): Sizes {
  try {
    return {
      ...DEFAULT_SIZES,
      ...(JSON.parse(localStorage.getItem(SIZES_KEY) ?? '{}') as Partial<Sizes>),
    };
  } catch {
    return DEFAULT_SIZES;
  }
}

/** A drag handle between two editor columns; arrow keys work too. */
function Splitter({
  side,
  value,
  onResize,
}: {
  side: keyof Sizes;
  value: number;
  onResize: (side: keyof Sizes, px: number) => void;
}) {
  // The palette grows to the right, the settings panel to the left.
  const dir = side === 'pal' ? 1 : -1;
  return (
    <div
      className={`splitter splitter-${side}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={side === 'pal' ? 'Resize the steps panel' : 'Resize the settings panel'}
      aria-valuenow={value}
      tabIndex={0}
      onPointerDown={(e) => {
        e.preventDefault();
        const startX = e.clientX;
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        const move = (m: PointerEvent) => {
          onResize(side, value + dir * (m.clientX - startX));
        };
        const up = () => {
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerup', up);
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
      }}
      onDoubleClick={() => {
        onResize(side, DEFAULT_SIZES[side]);
      }}
      onKeyDown={(e) => {
        const step = e.key === 'ArrowRight' ? 20 : e.key === 'ArrowLeft' ? -20 : 0;
        if (step === 0) return;
        e.preventDefault();
        onResize(side, value + dir * step);
      }}
    />
  );
}

export function AutomationEditor({ id, can }: { id: string; can: Can }) {
  const isNew = id === 'new';
  const loaded = useLoad<{
    workflow: Workflow;
    enrollments: Run[];
    nextRun: string | null;
    feed: { checkedAt: string; error: string | null; waiting: number } | null;
  }>(isNew ? null : 'workflow', { id });
  const actions = useLoad<ActionInfo[]>('actions');
  const events = useLoad<string[]>('events');
  const [def, setDef] = useState<Definition>(emptyDefinition);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [startAt, setStartAt] = useState<XY>({ x: 0, y: 0 });
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  // The last "Run" from here: how each step went, shown on the canvas.
  const [ran, setRan] = useState<Map<string, RunMark> | undefined>(undefined);
  // Bumped by the Run button to bring the "Run it" card into view.
  const [runAsked, setRunAsked] = useState(0);
  const action = useAction();
  const editable = can('updateWorkflow');
  const [sizes, setSizes] = useState<Sizes>(savedSizes);
  const [full, setFull] = useState(false);
  const editorRef = useRef<HTMLDivElement>(null);
  // A list to begin with on a phone, where dragging boxes and arrows is hard.
  const [asList, setAsList] = useState(() => window.matchMedia('(max-width: 640px)').matches);
  const settingsRef = useShowSettings(asList, selected);
  const resize = (side: keyof Sizes, px: number) => {
    setSizes((s) => ({ ...s, [side]: clampWidth(px, editorRef.current?.clientWidth ?? 1200) }));
  };
  useEffect(() => {
    localStorage.setItem(SIZES_KEY, JSON.stringify(sizes));
  }, [sizes]);

  useEffect(() => {
    if (loaded.data === null) return;
    setDef(loaded.data.workflow.definition as Definition);
    setName(loaded.data.workflow.name);
    setDirty(false);
  }, [loaded.data]);

  const labels = useMemo(
    () => Object.fromEntries((actions.data ?? []).map((a) => [a.name, a.label])),
    [actions.data],
  );
  const step = def.nodes.find((n) => n.id === selected) ?? null;
  const review = useLoad<ReviewedStep[]>('aiReviewSteps', { definition: def });
  const issues = problems(def);
  const workflow = loaded.data?.workflow;

  const edit = (fn: (d: Definition) => Definition) => {
    setDef((d) => fn(d));
    setDirty(true);
    setSaved(null);
    setRan(undefined);
  };

  const addFromPalette = (type: StepType, actionName?: string) => {
    edit((d) => {
      const id2 = freshId(d);
      setSelected(id2);
      // Join it to the open step if it has a free path, otherwise to the last step.
      const open = d.nodes.find((n) => n.id === selected);
      if (asList && open !== undefined) {
        const place = { x: (open.ui?.x ?? 0) + 40, y: (open.ui?.y ?? 0) + 75 };
        const between = insertAfter(d, open.id, newStep(type, id2, place, actionName));
        if (between !== d) return between;
      }
      const freeOf = (n: Step | undefined) =>
        n === undefined ? undefined : outlets(n).find((o) => o.target === null);
      const from = freeOf(open) === undefined ? d.nodes.at(-1) : open;
      const free = freeOf(from);
      // Put it under the path it hangs from, side by side with that step's other paths.
      const lowest = Math.max(0, ...d.nodes.map((n) => n.ui?.y ?? 0));
      const pathIndex =
        from === undefined || free === undefined
          ? 0
          : outlets(from).findIndex((o) => o.handle === free.handle);
      const spot = {
        x: from?.ui === undefined ? 0 : from.ui.x + pathIndex * 260,
        y: from?.ui === undefined ? lowest + 150 : from.ui.y + 150,
      };
      while (
        d.nodes.some(
          (n) =>
            n.ui !== undefined &&
            Math.abs(n.ui.x - spot.x) < 200 &&
            Math.abs(n.ui.y - spot.y) < 100,
        )
      )
        spot.y += 120;
      let next = addStep(d, newStep(type, id2, spot, actionName));
      if (from !== undefined && free !== undefined) next = connect(next, from.id, free.handle, id2);
      return next;
    });
  };

  const save = () =>
    action.run(async () => {
      if (isNew) {
        const wf = await call<Workflow>('createWorkflow', { name, definition: def });
        setDirty(false);
        go(`/automations/${wf.id}`);
        return;
      }
      await call('updateWorkflow', { id, name, definition: def });
      setDirty(false);
      setSaved('Saved.');
      loaded.reload();
    });
  const canSave = editable && !action.busy && name.trim() !== '' && issues.length === 0;
  const canRun = workflow !== undefined || canSave;
  const runIt = () => {
    setSelected(null);
    setRunAsked((n) => n + 1);
    if (isNew || dirty) void save();
  };

  if (loaded.error !== null) return <ErrorNote error={loaded.error} />;
  if (!isNew && loaded.data === null) return <Loading what="automation" />;

  return (
    <>
      <Header title={isNew ? 'New automation' : name}>
        {workflow === undefined ? null : (
          <Badge
            tone={
              workflow.status === 'active'
                ? 'good'
                : workflow.status === 'paused'
                  ? 'warn'
                  : 'plain'
            }
          >
            {workflow.status}
          </Badge>
        )}
        {workflow !== undefined && can('setWorkflowStatus') ? (
          <button
            type="button"
            disabled={action.busy || dirty}
            onClick={() => {
              void action
                .run(() =>
                  call('setWorkflowStatus', {
                    id,
                    status: workflow.status === 'active' ? 'paused' : 'active',
                  }),
                )
                .then(loaded.reload);
            }}
          >
            {workflow.status === 'active' ? 'Pause' : 'Switch on'}
          </button>
        ) : null}
        {workflow !== undefined && can('duplicateWorkflow') ? (
          <ActionButton
            label="Make a copy"
            run={async () => {
              const copy = await call<Workflow>('duplicateWorkflow', { id });
              go(`/automations/${copy.id}`);
            }}
          />
        ) : null}
        {workflow !== undefined && can('exportWorkflow') ? (
          <ActionButton
            label="Download"
            run={async () => {
              const file = await call<{ name: string }>('exportWorkflow', { id });
              saveFile(
                `${file.name.replace(/[^\p{L}\p{N}]+/gu, '-')}.json`,
                JSON.stringify(file, null, 2),
                'application/json',
              );
            }}
          />
        ) : null}
        {workflow !== undefined && can('deleteWorkflow') ? (
          <button
            type="button"
            className="danger"
            onClick={() => {
              void action
                .run(() => call('deleteWorkflow', { id }))
                .then((ok) => {
                  if (ok) go('/automations');
                });
            }}
          >
            Delete
          </button>
        ) : null}
      </Header>
      <ErrorNote error={action.error ?? actions.error} />
      {saved === null ? null : <p className="muted">{saved}</p>}
      {issues.length > 0 && def.nodes.length > 0 ? (
        <ul className="issues">
          {issues.map((i) => (
            <li key={i}>{i}</li>
          ))}
        </ul>
      ) : null}
      <Needs def={def} />
      {isNew && can('ask') ? (
        <Describe
          onDraft={(d, n) => {
            setDef(d);
            setName(n);
            setDirty(true);
          }}
        />
      ) : null}
      {isNew && def.nodes.length === 0 ? (
        <ReadyMade
          onDraft={(d, n) => {
            setDef(d);
            setName(n);
            setDirty(true);
          }}
        />
      ) : null}
      <div className="row step-view" role="group" aria-label="How to show the steps">
        {(['Drawing', 'List'] as const).map((view) => (
          <button
            key={view}
            type="button"
            aria-pressed={asList === (view === 'List')}
            onClick={() => {
              setAsList(view === 'List');
            }}
          >
            {view}
          </button>
        ))}
        {asList && editable ? (
          <button
            type="button"
            className="primary"
            disabled={!canSave || (!isNew && !dirty)}
            onClick={() => void save()}
          >
            {isNew ? 'Create draft' : dirty ? 'Save changes' : 'Saved'}
          </button>
        ) : null}
      </div>
      <div
        ref={editorRef}
        className={asList ? 'editor as-list' : full ? 'editor full' : 'editor'}
        style={{ '--pal': `${sizes.pal}px`, '--insp': `${sizes.insp}px` } as CSSProperties}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && full) setFull(false);
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            if (canSave && (isNew || dirty)) void save();
          }
        }}
      >
        {asList ? (
          <StepList
            def={def}
            labels={labels}
            editable={editable}
            selected={selected}
            onSelect={setSelected}
            onChange={edit}
            tools={[
              ...(actions.data ?? []).map((a) => ({
                ...{ type: 'action' as const, action: a.name, label: a.label },
              })),
              ...STEP_KINDS,
            ]}
            onAdd={addFromPalette}
          />
        ) : null}
        {editable && !asList ? (
          <aside className="palette" aria-label="Steps you can add">
            <h3>Do something</h3>
            {(actions.data ?? []).map((a) => (
              <button
                type="button"
                key={a.name}
                className="tool"
                title={a.description}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData(
                    'application/sam-step',
                    JSON.stringify({ type: 'action', action: a.name }),
                  );
                }}
                onClick={() => {
                  addFromPalette('action', a.name);
                }}
              >
                {a.label}
              </button>
            ))}
            <h3>Flow</h3>
            {STEP_KINDS.map((k) => (
              <button
                type="button"
                key={k.type}
                className="tool"
                title={k.hint}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData('application/sam-step', JSON.stringify({ type: k.type }));
                }}
                onClick={() => {
                  addFromPalette(k.type);
                }}
              >
                {k.label}
              </button>
            ))}
            <h3>For people</h3>
            <button
              type="button"
              className="tool"
              title="A note on the canvas for whoever reads this next"
              onClick={() => {
                const added = addNote(def);
                edit(() => added.def);
                setSelected(added.key);
              }}
            >
              Sticky note
            </button>
            <p className="muted small">
              Click or drag a step onto the canvas, then drag from a dot to join steps.
            </p>
          </aside>
        ) : null}
        {editable && !asList ? <Splitter side="pal" value={sizes.pal} onResize={resize} /> : null}
        {asList ? null : <Splitter side="insp" value={sizes.insp} onResize={resize} />}
        {asList ? null : (
          <ReactFlowProvider>
            <Canvas
              def={def}
              labels={labels}
              editable={editable}
              onChange={edit}
              selected={selected}
              onSelect={setSelected}
              startAt={startAt}
              onStartMoved={setStartAt}
              ran={ran}
              review={review.data ?? undefined}
              toolbar={
                <>
                  <button
                    type="button"
                    aria-pressed={full}
                    title={full ? 'Exit full view (Esc)' : 'Full view'}
                    onClick={() => {
                      setFull(!full);
                    }}
                  >
                    {full ? (
                      <Minimize2 size={14} aria-hidden="true" />
                    ) : (
                      <Maximize2 size={14} aria-hidden="true" />
                    )}{' '}
                    {full ? 'Exit full view' : 'Full view'}
                  </button>
                  {editable || can('runWorkflow') ? (
                    <>
                      {editable ? (
                        <button
                          type="button"
                          disabled={!canSave || (!isNew && !dirty)}
                          title="Save (⌘S / Ctrl+S)"
                          onClick={() => void save()}
                        >
                          <Save size={14} aria-hidden="true" />{' '}
                          {isNew ? 'Create draft' : dirty ? 'Save changes' : 'Saved'}
                        </button>
                      ) : null}
                      {can('runWorkflow') ? (
                        <button
                          type="button"
                          className="primary"
                          disabled={!canRun || action.busy}
                          title="Run it for someone now"
                          onClick={runIt}
                        >
                          <Play size={14} aria-hidden="true" /> Run
                        </button>
                      ) : null}
                    </>
                  ) : null}
                </>
              }
            />
          </ReactFlowProvider>
        )}
        <aside ref={settingsRef} className="inspector" aria-label="Settings">
          {selected !== null &&
          (noteOf(selected, def) !== undefined || groupOf(selected, def) !== undefined) ? (
            <ItemEditor
              item={selected}
              def={def}
              disabled={!editable}
              edit={edit}
              onClose={() => {
                setSelected(null);
              }}
            />
          ) : step === null ? (
            <>
              <h3>Automation</h3>
              <Field label="Name">
                <input
                  value={name}
                  disabled={!editable}
                  onChange={(e) => {
                    setName(e.target.value);
                    setDirty(true);
                  }}
                />
              </Field>
              <TriggerEditor
                trigger={def.trigger}
                events={events.data ?? []}
                disabled={!editable}
                onChange={(t) => {
                  edit((d) => ({ ...d, trigger: t }));
                }}
              />
              <Field label="Stop when they… (optional, comma separated)">
                <input
                  disabled={!editable}
                  list="sam-events"
                  value={(def.exitOn ?? []).join(', ')}
                  onChange={(e) => {
                    const list = e.target.value
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean);
                    edit((d) => {
                      const { exitOn: _x, ...rest } = d;
                      return list.length === 0 ? rest : { ...rest, exitOn: list };
                    });
                  }}
                  placeholder="email.replied"
                />
              </Field>
              {workflow === undefined ? null : (
                <TryIt
                  workflowId={id}
                  def={def}
                  labels={labels}
                  status={workflow.status}
                  dirty={dirty}
                  asked={runAsked}
                  can={can}
                  onRan={(steps) => {
                    setRan(runMarks(steps));
                    loaded.reload();
                  }}
                />
              )}
              {workflow === undefined ? null : (
                <Results
                  id={id}
                  runs={loaded.data}
                  stepName={(nodeId) => {
                    const n = def.nodes.find((x) => x.id === nodeId);
                    return n === undefined ? 'a step since removed' : describeStep(n, labels);
                  }}
                />
              )}
              {workflow === undefined || !can('reviewAutomation') ? null : (
                <ReviewAutomation
                  id={id}
                  changed={dirty}
                  onUse={(after) => {
                    edit(() => after);
                  }}
                />
              )}
              {loaded.data === null ? null : (
                <RunHistory
                  runs={loaded.data.enrollments}
                  onFix={(nodeId, params) => {
                    edit((d) => updateStep(d, nodeId, { params }));
                  }}
                  reload={loaded.reload}
                  can={can}
                  stepName={(nodeId) => {
                    const n = def.nodes.find((x) => x.id === nodeId);
                    return n === undefined ? nodeId : describeStep(n, labels);
                  }}
                />
              )}
              {loaded.data?.feed == null ? null : loaded.data.feed.error === null ? (
                <p className="muted small">
                  Feed checked {when(loaded.data.feed.checkedAt)}
                  {loaded.data.feed.waiting === 0
                    ? '.'
                    : `. New items waiting to start: ${String(loaded.data.feed.waiting)}.`}
                </p>
              ) : (
                <ErrorNote
                  error={`The feed could not be read (${when(loaded.data.feed.checkedAt)}): ${loaded.data.feed.error}. SAM keeps trying.`}
                />
              )}
              {workflow === undefined ? null : (
                <CheckCard
                  id={id}
                  version={workflow.version}
                  definition={workflow.definition as Definition}
                  dirty={dirty}
                  can={can}
                  done={loaded.reload}
                />
              )}
              {workflow === undefined ? null : (
                <Versions
                  id={id}
                  version={workflow.version}
                  dirty={dirty}
                  can={can}
                  restored={loaded.reload}
                />
              )}
              {workflow?.status === 'active' && can('enrollList') ? (
                <RunForList
                  workflowId={id}
                  nextRun={loaded.data?.nextRun ?? null}
                  done={loaded.reload}
                />
              ) : null}
            </>
          ) : (
            <>
              <StepEditor
                key={step.id}
                review={review.data?.find((r) => r.nodeId === step.id)}
                owner={can('createUser')}
                step={step}
                actions={actions.data ?? []}
                events={events.data ?? []}
                disabled={!editable}
                onChange={(patch) => {
                  edit((d) => updateStep(d, step.id, patch));
                }}
                onRemove={() => {
                  edit((d) => (asList ? takeOut : removeStep)(d, step.id));
                  setSelected(null);
                }}
                onClose={() => {
                  setSelected(null);
                }}
              />
              <StepGroup step={step} def={def} disabled={!editable} edit={edit} />
            </>
          )}
        </aside>
      </div>
      <datalist id="sam-events">
        {(events.data ?? []).map((e) => (
          <option key={e} value={e} />
        ))}
      </datalist>
    </>
  );
}

function TriggerEditor({
  trigger,
  events,
  disabled,
  onChange,
}: {
  trigger: Trigger;
  events: string[];
  disabled: boolean;
  onChange: (t: Trigger) => void;
}) {
  const lists = useLoad<{ id: string; name: string }[]>('segments');
  const value =
    trigger.type === 'manual'
      ? 'manual'
      : trigger.type !== 'event'
        ? trigger.type
        : trigger.eventType;
  return (
    <>
      <Field label="Starts">
        <select
          disabled={disabled}
          value={value}
          onChange={(e) => {
            const v = e.target.value;
            onChange(
              v === 'manual'
                ? { type: 'manual' }
                : v === 'schedule'
                  ? { type: 'schedule', every: 'day', at: '09:00', segmentId: '' }
                  : v === 'date'
                    ? { type: 'date', field: '', at: '09:00' }
                    : v === 'feed'
                      ? { type: 'feed', url: '', segmentId: '' }
                      : { type: 'event', eventType: v },
            );
          }}
        >
          <option value="manual">When I start someone by hand</option>
          <option value="schedule">On a schedule, for everyone in a list</option>
          <option value="date">On a date in each person&apos;s record (birthday, renewal…)</option>
          <option value="feed">When a website feed has something new, for a list</option>
          {events.map((ev) => (
            <option key={ev} value={ev}>
              When {ev.replaceAll('.', ' ').replaceAll('_', ' ')}
            </option>
          ))}
          {trigger.type === 'event' && !events.includes(trigger.eventType) ? (
            <option value={trigger.eventType}>When {trigger.eventType}</option>
          ) : null}
        </select>
      </Field>
      {trigger.type === 'event' ? (
        <StartRules trigger={trigger} disabled={disabled} onChange={onChange} />
      ) : null}
      {trigger.type === 'date' ? (
        <DateTriggerFields trigger={trigger} disabled={disabled} onChange={onChange} />
      ) : null}
      {trigger.type === 'feed' ? (
        <div className="settings-form">
          <Field label="Address of the feed (RSS or Atom)">
            <input
              type="url"
              disabled={disabled}
              placeholder="https://example.com/feed.xml"
              value={trigger.url}
              onChange={(e) => {
                onChange({ ...trigger, url: e.target.value });
              }}
            />
          </Field>
          <Field label="Each new item starts everyone in">
            <select
              disabled={disabled}
              value={trigger.segmentId}
              onChange={(e) => {
                onChange({ ...trigger, segmentId: e.target.value });
              }}
            >
              <option value="">Choose a list…</option>
              {(lists.data ?? []).map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </Field>
          <p className="muted small">
            SAM looks every 15 minutes. What is in the feed when you switch this on doesn&apos;t
            count; after that each item starts the automation once. Steps can use{' '}
            {'{{trigger.title}}'}, {'{{trigger.link}}'}, {'{{trigger.summary}}'} and{' '}
            {'{{trigger.date}}'}. If people are still going through an earlier item, the next one
            waits for them, a day at most.
          </p>
        </div>
      ) : null}
      {trigger.type === 'schedule' ? (
        <div className="settings-form">
          <Field label="How often">
            <select
              disabled={disabled}
              value={trigger.every}
              onChange={(e) => {
                onChange({ ...trigger, every: e.target.value as typeof trigger.every });
              }}
            >
              <option value="hour">Every hour</option>
              <option value="day">Every day</option>
              <option value="week">Every week</option>
              <option value="month">Every month</option>
            </select>
          </Field>
          {trigger.every === 'week' ? (
            <Field label="Day of the week">
              <select
                disabled={disabled}
                value={trigger.weekday ?? 1}
                onChange={(e) => {
                  onChange({ ...trigger, weekday: Number(e.target.value) });
                }}
              >
                {['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map(
                  (d, i) => (
                    <option key={d} value={i}>
                      {d}
                    </option>
                  ),
                )}
              </select>
            </Field>
          ) : null}
          {trigger.every === 'month' ? (
            <Field label="Day of the month">
              <input
                type="number"
                min={1}
                max={28}
                disabled={disabled}
                value={trigger.dayOfMonth ?? 1}
                onChange={(e) => {
                  onChange({ ...trigger, dayOfMonth: Number(e.target.value) });
                }}
              />
            </Field>
          ) : null}
          <Field label={trigger.every === 'hour' ? 'Minutes past the hour (time)' : 'Time'}>
            <input
              type="time"
              disabled={disabled}
              value={trigger.at ?? '09:00'}
              onChange={(e) => {
                onChange({ ...trigger, at: e.target.value });
              }}
            />
          </Field>
          <Field label="For everyone in">
            <select
              aria-label="Scheduled list"
              disabled={disabled}
              value={trigger.segmentId}
              onChange={(e) => {
                onChange({ ...trigger, segmentId: e.target.value });
              }}
            >
              <option value="">Choose a list…</option>
              {(lists.data ?? []).map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
      ) : null}
    </>
  );
}

/** The date field, how many days before or after, every year or once, and the time. */
function DateTriggerFields({
  trigger,
  disabled,
  onChange,
}: {
  trigger: Extract<Trigger, { type: 'date' }>;
  disabled: boolean;
  onChange: (t: Trigger) => void;
}) {
  const fields = useLoad<{ key: string; label: string; type: string }[]>('customFields', {
    objectType: 'contact',
  });
  const dates = (fields.data ?? []).filter((f) => f.type === 'date');
  const n = trigger.daysBefore ?? 0;
  const side = n === 0 ? 'on' : n > 0 ? 'before' : 'after';
  const set = (days: number, s: string) => {
    const next = { ...trigger };
    const value = s === 'on' ? 0 : s === 'before' ? days : -days;
    if (value === 0) Reflect.deleteProperty(next, 'daysBefore');
    else next.daysBefore = value;
    onChange(next);
  };
  return (
    <div className="settings-form">
      <Field label="Date field">
        <select
          disabled={disabled}
          value={trigger.field}
          onChange={(e) => {
            onChange({ ...trigger, field: e.target.value });
          }}
        >
          <option value="">Choose a date field…</option>
          {dates.map((f) => (
            <option key={f.key} value={`custom.${f.key}`}>
              {f.label}
            </option>
          ))}
        </select>
      </Field>
      {fields.data !== null && dates.length === 0 ? (
        <p className="muted">Add a date field to contacts first (Contacts &gt; Fields).</p>
      ) : null}
      <Field label="Day it starts">
        <select
          disabled={disabled}
          value={side}
          onChange={(e) => {
            set(Math.max(Math.abs(n), 1), e.target.value);
          }}
        >
          <option value="on">On the day</option>
          <option value="before">Days before</option>
          <option value="after">Days after</option>
        </select>
      </Field>
      {side === 'on' ? null : (
        <Field label="How many days">
          <input
            type="number"
            min={1}
            max={365}
            disabled={disabled}
            value={Math.abs(n)}
            onChange={(e) => {
              set(Math.min(365, Math.max(1, Math.floor(Number(e.target.value)) || 1)), side);
            }}
          />
        </Field>
      )}
      <Field label="Time">
        <input
          type="time"
          disabled={disabled}
          value={trigger.at ?? '09:00'}
          onChange={(e) => {
            onChange({ ...trigger, at: e.target.value });
          }}
        />
      </Field>
      <label className="check">
        <input
          type="checkbox"
          disabled={disabled}
          checked={trigger.yearly === true}
          onChange={(e) => {
            const next = { ...trigger };
            if (e.target.checked) next.yearly = true;
            else Reflect.deleteProperty(next, 'yearly');
            onChange(next);
          }}
        />
        Every year (ignore the year, as for birthdays)
      </label>
    </div>
  );
}

function DurationInput({
  value,
  onChange,
  disabled,
}: {
  value: Duration | undefined;
  onChange: (d: Duration) => void;
  disabled: boolean;
}) {
  const v = value ?? {};
  const set = (k: keyof Duration, raw: string) => {
    const n = raw === '' ? undefined : Math.max(0, Math.floor(Number(raw)));
    const next = { ...v };
    if (n === undefined || n === 0) Reflect.deleteProperty(next, k);
    else next[k] = n;
    onChange(next);
  };
  return (
    <div className="row duration">
      {(['days', 'hours', 'minutes'] as const).map((k) => (
        <label key={k} className="row small">
          <input
            type="number"
            min="0"
            aria-label={k}
            disabled={disabled}
            value={v[k] ?? ''}
            onChange={(e) => {
              set(k, e.target.value);
            }}
          />
          {k}
        </label>
      ))}
    </div>
  );
}

function StepEditor({
  step,
  review,
  owner,
  actions,
  events,
  disabled,
  onChange,
  onRemove,
  onClose,
}: {
  step: Step;
  /** Set when this step sends words the AI wrote. */
  review: ReviewedStep | undefined;
  /** Only an owner may switch the check off. */
  owner: boolean;
  actions: ActionInfo[];
  events: string[];
  disabled: boolean;
  onChange: (patch: Partial<Step>) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const [codeEdits, setCodeEdits] = useState(0);
  return (
    <>
      <div className="row between">
        <h3>{KIND_NAMES[step.type]} step</h3>
        <button type="button" className="link" onClick={onClose}>
          Done
        </button>
      </div>
      <Field label="Label on the canvas (optional)">
        <input
          disabled={disabled}
          value={step.label ?? ''}
          maxLength={100}
          onChange={(e) => {
            onChange({
              label: e.target.value === '' ? undefined : e.target.value,
            } as Partial<Step>);
          }}
        />
      </Field>
      {step.type === 'action' ? (
        <>
          <Field label="Do">
            <select
              disabled={disabled}
              value={step.action}
              onChange={(e) => {
                onChange({ action: e.target.value, params: {} });
              }}
            >
              {actions.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.label}
                </option>
              ))}
            </select>
          </Field>
          <p className="muted small">{actions.find((a) => a.name === step.action)?.description}</p>
          {review === undefined ? null : (
            <div className="ai-review" role="note">
              <p>
                {review.waits
                  ? 'The AI writes part of this message, so it waits under Approvals until someone reads it and says yes. After 7 days without an answer it is not sent.'
                  : 'The AI writes part of this message, and it is sent without anyone reading it first.'}
              </p>
              <label className="check">
                <input
                  type="checkbox"
                  disabled={disabled || (!owner && step.aiReview !== false)}
                  checked={step.aiReview === false}
                  onChange={(e) => {
                    onChange({ aiReview: e.target.checked ? false : undefined });
                  }}
                />
                Send without a person reading it{owner ? '' : ' (only an owner can choose this)'}
              </label>
            </div>
          )}
          <p className="muted small">
            Text can use {'{{firstName}}'} and other contact fields, {'{{trigger.…}}'} for what
            started the run (e.g. {'{{trigger.answers.message}}'}), and {'{{steps.<step id>.…}}'}{' '}
            for what earlier steps made. This step's id is <code>{step.id}</code>. {'{{shared.…}}'}{' '}
            is one of your <a href="#/shared">shared values</a>.
          </p>
          {step.action === 'for_each' ? (
            <RepeatFields
              params={step.params ?? {}}
              actions={actions}
              disabled={disabled}
              onChange={(params) => {
                onChange({ params });
              }}
            />
          ) : step.action === 'find_row' || step.action === 'save_row' ? (
            <LookupFields
              action={step.action}
              params={step.params ?? {}}
              stepId={step.id}
              disabled={disabled}
              onChange={(params) => {
                onChange({ params });
              }}
            />
          ) : step.action === 'read_document' ? (
            <DocumentFactsFields
              key={step.id}
              params={step.params ?? {}}
              stepId={step.id}
              disabled={disabled}
              onChange={(params) => {
                onChange({ params });
              }}
            />
          ) : step.action === 'ai_agent' ? (
            <AgentStepFields
              schema={actions.find((a) => a.name === step.action)?.settings ?? {}}
              params={step.params ?? {}}
              disabled={disabled}
              onChange={(params) => {
                onChange({ params });
              }}
            />
          ) : step.action === 'make_pdf' ? (
            <PdfStepFields
              params={step.params ?? {}}
              disabled={disabled}
              onChange={(params) => {
                onChange({ params });
              }}
            />
          ) : actions.find((a) => a.name === step.action)?.settings.properties?.login !==
            undefined ? (
            <AppStepFields
              key={step.action}
              action={step.action}
              schema={actions.find((a) => a.name === step.action)?.settings ?? {}}
              params={step.params ?? {}}
              disabled={disabled}
              onChange={(params) => {
                onChange({ params });
              }}
            />
          ) : (
            <SettingsForm
              schema={actions.find((a) => a.name === step.action)?.settings ?? {}}
              value={step.params ?? {}}
              disabled={disabled}
              onChange={(params) => {
                onChange({ params });
              }}
            />
          )}
          {step.action === 'stop_with_error' ? null : (
            <label className="check">
              <input
                type="checkbox"
                disabled={disabled}
                checked={step.onError !== undefined}
                onChange={(e) => {
                  onChange({ onError: e.target.checked ? null : undefined });
                }}
              />
              If it still fails after 3 tries, go another way
            </label>
          )}
          {step.onError === undefined ? null : (
            <p className="muted small">
              Join the “if it fails” path to the steps to take instead (left unjoined, the run
              stops). They can use {`{{steps.${step.id}.error}}`} to say what went wrong.
            </p>
          )}
        </>
      ) : null}
      {step.type === 'wait' ? (
        <Field label="Wait for">
          <DurationInput
            disabled={disabled}
            value={step.duration}
            onChange={(duration) => {
              onChange({ duration });
            }}
          />
        </Field>
      ) : null}
      {step.type === 'wait_until' ? (
        <WaitUntilFields step={step} disabled={disabled} onChange={onChange} />
      ) : null}
      {step.type === 'wait_for_event' ? (
        <>
          <Field label="Until they…">
            <input
              disabled={disabled}
              list="sam-events"
              value={step.eventType}
              onChange={(e) => {
                onChange({ eventType: e.target.value });
              }}
            />
          </Field>
          <Field label="Give up after">
            <DurationInput
              disabled={disabled}
              value={step.within}
              onChange={(within) => {
                onChange({ within });
              }}
            />
          </Field>
          <p className="muted small">Known events: {events.slice(0, 12).join(', ')}…</p>
        </>
      ) : null}
      {step.type === 'condition' ? (
        <div className="field">
          <span>Who goes the “yes” way</span>
          {isSimpleFilter(step.filter) ? (
            <FilterRules
              key={codeEdits}
              initial={step.filter}
              disabled={disabled}
              onChange={(filter) => {
                onChange({ filter });
              }}
            />
          ) : (
            <p className="muted small">
              This one is too detailed for the simple boxes. Change it as code below.
            </p>
          )}
          <p className="muted small">Everyone else goes the “no” way.</p>
          <CodeEditor
            label="Who goes the “yes” way"
            value={step.filter}
            disabled={disabled}
            onChange={(filter) => {
              setCodeEdits((n) => n + 1);
              if (filter !== undefined) onChange({ filter });
            }}
          />
        </div>
      ) : null}
      {step.type === 'split' ? (
        <>
          {step.branches.map((b, i) => (
            <div className="row" key={i}>
              <input
                aria-label={`Path ${String(i + 1)} name`}
                disabled={disabled}
                value={b.label ?? ''}
                onChange={(e) => {
                  onChange({
                    branches: step.branches.map((x, n) =>
                      n === i ? { ...x, label: e.target.value } : x,
                    ),
                  });
                }}
              />
              <input
                type="number"
                min="1"
                max="100"
                aria-label={`Path ${String(i + 1)} percent`}
                disabled={disabled}
                value={b.weight}
                onChange={(e) => {
                  onChange({
                    branches: step.branches.map((x, n) =>
                      n === i ? { ...x, weight: Number(e.target.value) } : x,
                    ),
                  });
                }}
              />
              %
            </div>
          ))}
          {step.branches.length < 5 && !disabled ? (
            <button
              type="button"
              className="link"
              onClick={() => {
                onChange({
                  branches: [
                    ...step.branches,
                    {
                      label: String.fromCharCode(65 + step.branches.length),
                      weight: 1,
                      next: null,
                    },
                  ],
                });
              }}
            >
              Add a path
            </button>
          ) : null}
          <p className="muted small">
            Adds up to {step.branches.reduce((s, b) => s + b.weight, 0)}% (must be 100%).
          </p>
        </>
      ) : null}
      {step.type === 'branch' ? (
        <>
          <Field label="Look at">
            <input
              disabled={disabled}
              value={step.value}
              maxLength={500}
              placeholder="{{steps.step-1.category}}"
              onChange={(e) => {
                onChange({ value: e.target.value });
              }}
            />
          </Field>
          <p className="muted small">
            A value with tags, e.g. what an earlier step decided ({'{{steps.<step id>.category}}'})
            or a form answer ({'{{trigger.answers.budget}}'}). The first path whose rule matches is
            taken; text is compared without caring about capitals.
          </p>
          {step.cases.map((c, i) => (
            <div className="row" key={i}>
              <select
                aria-label={`Path ${String(i + 1)} rule`}
                disabled={disabled}
                value={c.op}
                onChange={(e) => {
                  onChange({
                    cases: step.cases.map((x, n) =>
                      n === i ? { ...x, op: e.target.value as BranchOp } : x,
                    ),
                  });
                }}
              >
                {BRANCH_OPS.map(([op, words]) => (
                  <option key={op} value={op}>
                    {words}
                  </option>
                ))}
              </select>
              {c.op === 'is_empty' || c.op === 'not_empty' ? null : (
                <input
                  aria-label={`Path ${String(i + 1)} value`}
                  disabled={disabled}
                  value={c.compare ?? ''}
                  maxLength={200}
                  onChange={(e) => {
                    onChange({
                      cases: step.cases.map((x, n) =>
                        n === i ? { ...x, compare: e.target.value } : x,
                      ),
                    });
                  }}
                />
              )}
              {step.cases.length > 1 && !disabled ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove path ${String(i + 1)}`}
                  onClick={() => {
                    onChange({ cases: step.cases.filter((_x, n) => n !== i) });
                  }}
                >
                  Remove
                </button>
              ) : null}
            </div>
          ))}
          {step.cases.length < 10 && !disabled ? (
            <button
              type="button"
              className="link"
              onClick={() => {
                onChange({ cases: [...step.cases, { op: 'equals', compare: '', next: null }] });
              }}
            >
              Add a path
            </button>
          ) : null}
          <p className="muted small">Anyone who matches no rule goes the “otherwise” way.</p>
        </>
      ) : null}
      {step.type === 'approval' ? (
        <>
          <Field label="Question">
            <input
              disabled={disabled}
              value={step.question}
              maxLength={300}
              onChange={(e) => {
                onChange({ question: e.target.value });
              }}
            />
          </Field>
          <Field label="If nobody answers, say no after">
            <DurationInput
              disabled={disabled}
              value={step.within ?? { days: 7 }}
              onChange={(within) => {
                onChange({ within });
              }}
            />
          </Field>
        </>
      ) : null}
      {disabled ? null : (
        <button type="button" className="danger" onClick={onRemove}>
          Remove step
        </button>
      )}
    </>
  );
}

/** The list, the action to repeat for each item in it, and that action's own settings. */
function RepeatFields({
  params,
  actions,
  disabled,
  onChange,
}: {
  params: Record<string, unknown>;
  actions: ActionInfo[];
  disabled: boolean;
  onChange: (params: Record<string, unknown>) => void;
}) {
  const inner = actions.find((a) => a.name === params.action);
  return (
    <div className="settings-form">
      <Field label="The list *">
        <textarea
          rows={3}
          disabled={disabled}
          placeholder="{{trigger.products}}"
          value={typeof params.list === 'string' ? params.list : ''}
          onChange={(e) => {
            onChange({ ...params, list: e.target.value });
          }}
        />
      </Field>
      <Field label="For each item, do *">
        <select
          disabled={disabled}
          value={inner?.name ?? ''}
          onChange={(e) => {
            const { action: _a, params: _p, ...rest } = params;
            onChange(
              e.target.value === '' ? rest : { ...rest, action: e.target.value, params: {} },
            );
          }}
        >
          <option value="">Choose…</option>
          {actions
            .filter((a) => a.name !== 'for_each')
            .map((a) => (
              <option key={a.name} value={a.name}>
                {a.label}
              </option>
            ))}
        </select>
      </Field>
      {inner === undefined ? null : (
        <>
          <p className="muted small">
            {inner.description} Use {'{{item}}'} for the item and {'{{itemNumber}}'} for its place
            in the list.
          </p>
          {inner.name === 'find_row' || inner.name === 'save_row' ? (
            <LookupFields
              key={inner.name}
              action={inner.name}
              params={(params.params ?? {}) as Record<string, unknown>}
              disabled={disabled}
              onChange={(p) => {
                onChange({ ...params, params: p });
              }}
            />
          ) : inner.name === 'ai_agent' ? (
            <AgentStepFields
              schema={inner.settings}
              params={(params.params ?? {}) as Record<string, unknown>}
              disabled={disabled}
              onChange={(p) => {
                onChange({ ...params, params: p });
              }}
            />
          ) : inner.name === 'make_pdf' ? (
            <PdfStepFields
              params={(params.params ?? {}) as Record<string, unknown>}
              disabled={disabled}
              onChange={(p) => {
                onChange({ ...params, params: p });
              }}
            />
          ) : inner.settings.properties?.login !== undefined ? (
            <AppStepFields
              key={inner.name}
              action={inner.name}
              schema={inner.settings}
              params={(params.params ?? {}) as Record<string, unknown>}
              disabled={disabled}
              onChange={(p) => {
                onChange({ ...params, params: p });
              }}
            />
          ) : (
            <SettingsForm
              key={inner.name}
              schema={inner.settings}
              value={(params.params ?? {}) as Record<string, unknown>}
              disabled={disabled}
              onChange={(p) => {
                onChange({ ...params, params: p });
              }}
            />
          )}
        </>
      )}
    </div>
  );
}

/** An AI step: one of the named agents with something extra to do, or a goal of its own. */
function AgentStepFields({
  schema,
  params,
  disabled,
  onChange,
}: {
  schema: JsonSchema;
  params: Record<string, unknown>;
  disabled: boolean;
  onChange: (params: Record<string, unknown>) => void;
}) {
  const named = typeof params.agent === 'string' ? params.agent : '';
  const all = Object.entries(schema.properties ?? {}).filter(([k]) => k !== 'agent');
  return (
    <>
      <AgentPicker
        value={named}
        disabled={disabled}
        onChange={(agent) => {
          const goal = params.goal === undefined ? {} : { goal: params.goal };
          onChange(agent === undefined ? goal : { ...goal, agent });
        }}
      />
      {named === '' ? null : (
        <p className="muted small">
          It works on the person this automation runs for, with its own goal, tools and limits. A
          goal here is extra, just for this step.
        </p>
      )}
      <SettingsForm
        key={named === '' ? 'own' : 'named'}
        schema={{
          ...schema,
          properties: Object.fromEntries(named === '' ? all : all.filter(([k]) => k === 'goal')),
          required: named === '' ? ['goal'] : [],
        }}
        value={params}
        disabled={disabled}
        onChange={onChange}
      />
    </>
  );
}

/** Which day (set, or from the person's record), moved by some days, and what if it is over. */
function WaitUntilFields({
  step,
  disabled,
  onChange,
}: {
  step: Extract<Step, { type: 'wait_until' }>;
  disabled: boolean;
  onChange: (patch: Partial<Step>) => void;
}) {
  const fields = useLoad<{ key: string; label: string; type: string }[]>('customFields', {
    objectType: 'contact',
  });
  const dates = (fields.data ?? []).filter((f) => f.type === 'date');
  return (
    <>
      <Field label="Which date">
        <select
          disabled={disabled}
          value={step.field ?? ''}
          onChange={(e) => {
            onChange(
              e.target.value === ''
                ? { field: undefined, date: '' }
                : { field: e.target.value, date: undefined },
            );
          }}
        >
          <option value="">A day I choose</option>
          {dates.map((f) => (
            <option key={f.key} value={`custom.${f.key}`}>
              Their {f.label}
            </option>
          ))}
        </select>
      </Field>
      {step.field !== undefined ? null : (
        <Field label="Day">
          <input
            type="date"
            disabled={disabled}
            value={step.date ?? ''}
            onChange={(e) => {
              onChange({ date: e.target.value });
            }}
          />
        </Field>
      )}
      <Field label="Days after it (use a minus for days before)">
        <input
          type="number"
          min={-365}
          max={365}
          disabled={disabled}
          value={step.offsetDays ?? ''}
          onChange={(e) => {
            onChange({ offsetDays: e.target.value === '' ? undefined : Number(e.target.value) });
          }}
        />
      </Field>
      <Field label="Time">
        <input
          type="time"
          disabled={disabled}
          value={step.at ?? '09:00'}
          onChange={(e) => {
            onChange({ at: e.target.value });
          }}
        />
      </Field>
      <Field label="If it has already passed, or is empty">
        <select
          disabled={disabled}
          value={step.ifPassed}
          onChange={(e) => {
            onChange({ ifPassed: e.target.value as typeof step.ifPassed });
          }}
        >
          <option value="continue">Carry on with the next step</option>
          <option value="leave">Leave the automation</option>
        </select>
      </Field>
    </>
  );
}

/** Try the automation on one contact (nothing is sent), or start them in it for real. */
function TryIt({
  workflowId,
  def,
  labels,
  status,
  dirty,
  asked,
  can,
  onRan,
}: {
  workflowId: string;
  def: Definition;
  labels: Record<string, string>;
  status: string;
  dirty: boolean;
  /** Goes up each time the Run button is pressed: bring this card into view. */
  asked: number;
  can: Can;
  onRan: (steps: RunLogStep[]) => void;
}) {
  const [search, setSearch] = useState('');
  const found = useLoad<Page<Contact>>(search.trim().length < 2 ? null : 'contacts', {
    search: search.trim(),
    limit: 5,
  });
  const [contact, setContact] = useState<Contact | null>(null);
  const [steps, setSteps] = useState<{ nodeId: string; says: string }[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [log, setLog] = useState<RunLogStep[] | null>(null);
  const action = useAction();
  const searchBox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (asked === 0) return;
    searchBox.current?.scrollIntoView({ block: 'nearest' });
    searchBox.current?.focus();
  }, [asked]);
  const off = status !== 'active';
  const canRun = can('runWorkflow') && (!off || can('setWorkflowStatus'));
  const stepName = (nodeId: string | null) => {
    const node = def.nodes.find((n) => n.id === nodeId);
    return node === undefined ? 'Start' : describeStep(node, labels);
  };
  return (
    <Card title="Run it">
      <input
        ref={searchBox}
        aria-label="Find a contact"
        placeholder="Who for? Type a name or email"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
        }}
      />
      <ul className="list">
        {found.data?.items.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              className="link"
              onClick={() => {
                setContact(c);
                setSteps(null);
                setNote(null);
                setLog(null);
              }}
            >
              {personName(c)}
            </button>
          </li>
        ))}
      </ul>
      {contact === null ? null : (
        <>
          <p>
            For <strong>{personName(contact)}</strong>:
          </p>
          <div className="row">
            <button
              type="button"
              onClick={() => {
                void action.run(async () => {
                  setSteps(
                    (
                      await call<{ steps: { nodeId: string; says: string }[] }>('previewWorkflow', {
                        definition: def,
                        contactId: contact.id,
                      })
                    ).steps,
                  );
                });
              }}
            >
              Show what would happen
            </button>
            {canRun ? (
              <button
                type="button"
                className="primary"
                disabled={action.busy || dirty}
                title={dirty ? 'Save your changes first' : undefined}
                onClick={() => {
                  void action.run(async () => {
                    if (off) await call('setWorkflowStatus', { id: workflowId, status: 'active' });
                    const r = await call<{
                      enrollment: { status: string };
                      steps: RunLogStep[];
                    }>('runWorkflow', { workflowId, contactId: contact.id });
                    setSteps(null);
                    setLog(r.steps);
                    setNote(runSummary(r.enrollment.status, r.steps, def, labels));
                    onRan(r.steps);
                    cheer();
                  });
                }}
              >
                {off ? 'Switch on and run' : 'Run now'}
              </button>
            ) : null}
          </div>
        </>
      )}
      {steps === null ? null : (
        <ol className="list">
          {steps.map((s, i) => (
            <li key={i}>{s.says}</li>
          ))}
        </ol>
      )}
      {note === null ? null : (
        <p className="muted" role="status">
          {note}
        </p>
      )}
      {log === null ? null : (
        <ol className="list" aria-label="What ran">
          {log
            .filter((s) => s.nodeId !== null)
            .map((s, i) => (
              <li key={i}>
                {stepName(s.nodeId)}: {s.outcome.replaceAll('_', ' ')}
                {typeof s.detail.error === 'string' ? ` (${s.detail.error})` : ''}
              </li>
            ))}
        </ol>
      )}
      <ErrorNote error={action.error} />
    </Card>
  );
}

interface ReadyMadeInfo {
  id: string;
  area: string;
  why: string;
  says: string;
  needs: string[];
  recipe: { name: string };
}

/** Ready-made automations to start from. */
function ReadyMade({ onDraft }: { onDraft: (d: Definition, name: string) => void }) {
  const list = useLoad<ReadyMadeInfo[]>('readyMade');
  const action = useAction();
  if (list.data === null || list.data.length === 0) return null;
  return (
    <details className="ready-made">
      <summary>Or start from a ready-made automation ({list.data.length})</summary>
      <ul className="list">
        {list.data.map((r) => (
          <li key={r.id}>
            <div>
              <strong>{r.recipe.name}</strong> <Badge>{r.area}</Badge>
              <p className="muted small">{r.why}</p>
              {r.needs.length === 0 ? null : (
                <p className="muted small">Needs: {r.needs.join('; ')}</p>
              )}
            </div>
            <button
              type="button"
              disabled={action.busy}
              aria-label={`Use “${r.recipe.name}”`}
              onClick={() => {
                void action.run(async () => {
                  onDraft(
                    await call<Definition>('recipeToWorkflow', { recipe: r.recipe }),
                    r.recipe.name,
                  );
                });
              }}
            >
              Use this
            </button>
          </li>
        ))}
      </ul>
      <ErrorNote error={action.error ?? list.error} />
    </details>
  );
}

/** What has to be connected or turned on before the steps can work. */
function Needs({ def }: { def: Definition }) {
  const used = [
    ...new Set(
      def.nodes.flatMap((n) =>
        n.type !== 'action'
          ? []
          : n.action === 'for_each' && typeof n.params?.action === 'string'
            ? [n.action, n.params.action]
            : [n.action],
      ),
    ),
  ].sort();
  const needs = useLoad<string[]>(used.length === 0 ? null : 'workflowNeeds', {
    definition: { nodes: used.map((action) => ({ action })) },
  });
  const list = used.length === 0 ? [] : (needs.data ?? []);
  if (list.length === 0) return null;
  return (
    <ul className="issues" aria-label="Before it can run">
      {list.map((n) => (
        <li key={n}>Before it can run: {n}</li>
      ))}
    </ul>
  );
}

/** Describe the automation in plain words and let the local AI draw it. */
function Describe({ onDraft }: { onDraft: (d: Definition, name: string) => void }) {
  const [text, setText] = useState('');
  const action = useAction();
  return (
    <form
      className="row add-row"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const answer = await call<{ reply: string; changes: PlannedChange[] }>('ask', {
            request: `Make an automation: ${text}`,
          });
          const draft = answer.changes.find((c) => c.tool === 'draft_workflow');
          if (draft === undefined) throw new Error(answer.reply);
          const recipe = draft.args as { name?: string };
          onDraft(
            await call<Definition>('recipeToWorkflow', { recipe: draft.args }),
            recipe.name ?? 'New automation',
          );
        });
      }}
    >
      <input
        aria-label="Describe the automation"
        placeholder="Or describe it: when someone books, send a thank-you email and a task to call them in 2 days"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
      <button type="submit" disabled={text.trim() === '' || action.busy}>
        {action.busy ? 'Drawing…' : 'Draw it for me'}
      </button>
      <ErrorNote error={action.error} />
    </form>
  );
}

interface Run {
  id: string;
  status: string;
  contactId: string;
  contactName: string;
  startedAt: string;
  finishedAt: string | null;
}

interface RunStep {
  id: string;
  nodeId: string | null;
  outcome: string;
  detail: Record<string, unknown>;
  at: string;
}

const RUN_TONE: Record<string, string> = { completed: 'good', failed: 'bad', active: 'plain' };

/** What a step made, in short: "ticketId: 12, number: 4". */
function stepResult(detail: Record<string, unknown>): string {
  return Object.entries(detail)
    .filter(([k, v]) => !['action', 'error', 'reason'].includes(k) && v !== null)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(', ')
    .slice(0, 300);
}

/** How it did over the last 30 days, and what went wrong most. */
function Results({
  id,
  runs,
  stepName,
}: {
  id: string;
  /** Loaded again whenever the runs are. */
  runs: unknown;
  stepName: (nodeId: string) => string;
}) {
  const results = useLoad<WorkflowResults>('workflowResults', { id }, [runs]);
  const r = results.data;
  const minutes = r?.typicalMinutes ?? null;
  return (
    <Card title={`Results (last ${String(r?.days ?? 30)} days)`}>
      {r === null ? null : (
        <>
          <p>
            {r.started} started, {r.finished} finished, {r.failed} failed.
          </p>
          {r.successRate === null ? null : (
            <p>
              <strong>{r.successRate}%</strong> went well
            </p>
          )}
          {minutes === null ? null : (
            <p>
              Typical time to finish:{' '}
              {minutes === 0
                ? 'under a minute'
                : durationText({
                    days: Math.floor(minutes / 1440),
                    hours: Math.floor((minutes % 1440) / 60),
                    minutes: minutes % 60,
                  })}
            </p>
          )}
          {r.failures.length === 0 ? null : (
            <>
              <p className="muted small">What went wrong most:</p>
              <ul className="plain" aria-label="What went wrong most">
                {r.failures.map((f, i) => (
                  <li key={i}>
                    {f.message}{' '}
                    <span className="muted">
                      · {f.nodeId === null ? 'the run' : stepName(f.nodeId)} · {f.count}{' '}
                      {f.count === 1 ? 'time' : 'times'}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      <ErrorNote error={results.error} />
    </Card>
  );
}

/** Who went through this automation, what happened at each step, and a retry for failures. */
function RunHistory({
  runs,
  onFix,
  reload,
  can,
  stepName,
}: {
  runs: Run[];
  reload: () => void;
  can: Can;
  stepName: (nodeId: string) => string;
  onFix: (nodeId: string, params: Record<string, unknown>) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const steps = useLoad<{ steps: RunStep[] }>(open === null ? null : 'enrollment', { id: open });
  const action = useAction();
  const retry = (id: string) => {
    void action
      .run(() => call('retryEnrollment', { id }))
      .then((ok) => {
        if (ok) {
          reload();
          steps.reload();
        }
      });
  };
  return (
    <Card title={`Runs (${String(runs.length)})`}>
      {runs.length === 0 ? (
        <Empty>Nobody has gone through it yet.</Empty>
      ) : (
        <ul className="plain">
          {runs.map((r) => (
            <li key={r.id}>
              <div className="row spread">
                <span>
                  <a href={`#/contacts/${r.contactId}`}>{r.contactName}</a>{' '}
                  <Badge tone={RUN_TONE[r.status] ?? 'plain'}>{r.status}</Badge>{' '}
                  <span className="muted">{day(r.startedAt)}</span>
                </span>
                <span className="row">
                  <button
                    type="button"
                    className="small"
                    aria-label={`Steps for ${r.contactName}`}
                    onClick={() => {
                      setOpen(open === r.id ? null : r.id);
                    }}
                  >
                    {open === r.id ? 'Hide' : 'Steps'}
                  </button>
                  {r.status === 'failed' && can('retryEnrollment') ? (
                    <button
                      type="button"
                      className="small"
                      disabled={action.busy}
                      onClick={() => {
                        retry(r.id);
                      }}
                    >
                      Retry
                    </button>
                  ) : null}
                </span>
              </div>
              {open === r.id && steps.data !== null ? (
                <ol className="list">
                  {steps.data.steps.map((s, i, all) => {
                    const result = stepResult(s.detail);
                    const lastFailure =
                      r.status === 'failed' &&
                      s.outcome === 'failed' &&
                      !all.slice(i + 1).some((x) => x.outcome === 'failed');
                    return (
                      <li key={s.id}>
                        {s.nodeId ?? 'Run'}: {s.outcome}
                        {s.nodeId === null ? null : (
                          <span className="muted"> · {stepName(s.nodeId)}</span>
                        )}
                        <span className="muted"> · {when(s.at)}</span>
                        {result === '' ? null : <div className="small">{result}</div>}
                        {typeof s.detail.error === 'string' ? (
                          <div className="small error">Error: {s.detail.error}</div>
                        ) : typeof s.detail.reason === 'string' &&
                          (s.outcome !== 'completed' || s.detail.status === 'suppressed') ? (
                          <div className="small muted">{s.detail.reason}</div>
                        ) : null}
                        {lastFailure && s.nodeId !== null && can('retryEnrollment') ? (
                          <button
                            type="button"
                            className="small"
                            disabled={action.busy}
                            onClick={() => {
                              retry(r.id);
                            }}
                          >
                            Try again from here
                          </button>
                        ) : null}
                        {lastFailure && s.nodeId !== null && can('proposeFix') ? (
                          <FixWithAi runId={r.id} onUse={onFix} />
                        ) : null}
                      </li>
                    );
                  })}
                </ol>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={action.error} />
    </Card>
  );
}

/** Start everyone in a list now, and see when a scheduled automation runs next. */
function RunForList({
  workflowId,
  nextRun,
  done,
}: {
  workflowId: string;
  nextRun: string | null;
  done: () => void;
}) {
  const lists = useLoad<{ id: string; name: string; size?: number }[]>('segments');
  const [segmentId, setSegmentId] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const action = useAction();
  return (
    <Card title="Run for a list">
      {nextRun === null ? null : <p>Next scheduled run: {when(nextRun)}</p>}
      <div className="row">
        <select
          aria-label="List to run for"
          value={segmentId}
          onChange={(e) => {
            setSegmentId(e.target.value);
          }}
        >
          <option value="">Choose a list…</option>
          {(lists.data ?? []).map((l) => (
            <option key={l.id} value={l.id}>
              {l.name} ({l.size ?? 0})
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={segmentId === '' || action.busy}
          onClick={() => {
            void action.run(async () => {
              const r = await call<{ enrolled: number; skipped: number }>('enrollList', {
                workflowId,
                segmentId,
              });
              setNote(
                `Started ${String(r.enrolled)} ${r.enrolled === 1 ? 'person' : 'people'}${r.skipped > 0 ? `, skipped ${String(r.skipped)} (already in it or been through)` : ''}.`,
              );
              done();
            });
          }}
        >
          Run for everyone in it now
        </button>
      </div>
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={action.error} />
    </Card>
  );
}

interface VersionInfo {
  version: number;
  createdAt: string;
  steps: number;
  current: boolean;
}

/** Every saved version, and bringing an older one back (saved as the newest). */
function Versions({
  id,
  version,
  dirty,
  can,
  restored,
}: {
  id: string;
  version: number;
  dirty: boolean;
  can: Can;
  restored: () => void;
}) {
  const list = useLoad<VersionInfo[]>('workflowVersions', { id }, [version]);
  const action = useAction();
  return (
    <Card title="Versions">
      {dirty ? (
        <p className="muted small">Save or undo your changes to restore a version.</p>
      ) : null}
      <ul className="plain">
        {(list.data ?? []).map((v) => (
          <li key={v.version} className="row spread">
            <span>
              Version {v.version} <span className="muted">{when(v.createdAt)}</span>{' '}
              <span className="muted">
                · {v.steps} {v.steps === 1 ? 'step' : 'steps'}
              </span>{' '}
              {v.current ? <Badge tone="good">in use</Badge> : null}
            </span>
            {v.current || !can('restoreWorkflowVersion') ? null : (
              <button
                type="button"
                className="small"
                aria-label={`Restore version ${String(v.version)}`}
                disabled={dirty || action.busy}
                onClick={() => {
                  void action
                    .run(() => call('restoreWorkflowVersion', { id, version: v.version }))
                    .then((ok) => {
                      if (ok) restored();
                    });
                }}
              >
                Restore
              </button>
            )}
          </li>
        ))}
      </ul>
      {list.data === null ? null : (
        <CompareVersions
          key={list.data.length}
          id={id}
          versions={list.data.map((v) => v.version)}
        />
      )}
      <ErrorNote error={action.error ?? list.error} />
    </Card>
  );
}
