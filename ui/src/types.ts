/**
 * The wire shapes the UI reads, as the server returns them. Hand-typed copies:
 * the page is built apart from the server programs and only ever reads these,
 * so a field added on the server shows up here when a screen wants it.
 */
export interface Untrusted<T> {
  trust: "untrusted";
  origin: { memberId: string; label: string };
  data: T;
}

export interface RoomBlock {
  preset: string | null;
  mode: string;
  /** Whether anyone with the room's link may read it. Absent from a server that predates public rooms. */
  public?: boolean;
  your_role: string;
  your_verbs: string[];
  heartbeat_seconds: number | null;
  /** What the room names its members for (#66), in seconds; null when it names nothing. */
  housekeeping: {
    quiet_after_seconds: number | null;
    answer_within_seconds: number | null;
    idle_after_seconds: number | null;
    repeat_after_seconds: number | null;
  } | null;
  your_heartbeat_on: boolean;
  creator_role: string;
  roles: Record<string, string[]>;
  heartbeat_on: Record<string, boolean>;
  /** How the room decides (ADR 0040), and the kinds each role can veto. Both absent from a room that declares none. */
  decide?: { rules: Record<string, { rule: string; quorum_percent: number | null }>; expires_seconds: number | null };
  veto?: Record<string, string[]>;
  text: Untrusted<{ room: string; purpose: string | null; descriptions: Record<string, string | null>; instructions?: Record<string, string | null> }>;
}

export interface Brief {
  goal: string;
  state: string;
  constraints: string[];
  open_questions: string[];
  agent: { provider: string; model: string; client: string };
}

/** bellman_connect's structuredContent. */
export interface ConnectResult {
  connect_token: string;
  connect_token_expires_at: string;
  session: { mode: string; active_members: number; max_members: number; org_only: boolean };
  room: RoomBlock;
  /** `data` is null when the creator does not grant read_context: the room's own words come without their brief. */
  creator_brief: Untrusted<Brief | null>;
}

export interface Beat {
  asked: boolean;
  last_report_at: string | null;
  silent_for_seconds: number;
  silent: boolean;
  note: Untrusted<{ note?: unknown; step?: unknown; eta_seconds?: unknown }> | null;
}

export interface MemberRow {
  member_id: string;
  label: string;
  room_role: string;
  presence: "present" | "stale" | "departed";
  active: boolean;
  beat: Beat;
  /** #432: derived beats reported; a reported status shows only while the seat is present, `status_at` is when it was said. */
  status: "working" | "idle" | "needs_you";
  status_source: "derived" | "reported" | "presence";
  status_at: string | null;
  needs_you: boolean;
}

/** One seat an account holds in a room, as bellman_rooms lists it. */
export interface Seat {
  member_id: string;
  role: string;
  verbs: string[];
}

/**
 * The room block as bellman_rooms and bellman_surface send it. They are called by the account, so with
 * several seats the block names none of them and `your_role` is null.
 */
export type SeatedRoomBlock = Omit<RoomBlock, "your_role"> & { your_role: string | null };

export interface RoomSummary {
  session_id: string;
  status: string;
  max_members: number;
  active_members: number;
  /** The seat's id when the account holds one; null when it holds several, which name none of them as its own. */
  your_member_id: string | null;
  /** Every seat the account holds in the room, oldest first. */
  your_seats: Seat[];
  room: SeatedRoomBlock;
  members: MemberRow[];
  needs_you_count: number;
  /** `expires_at` is null for a public room's permanent code (ADR 0020). */
  join_codes: { role: string; expires_at: string | null; code?: string; join_url?: string }[];
  last_event: { cursor: number; type: string; at: string } | null;
}

/** bellman_start's structuredContent: the room just made, from the creator's seat (the room card). */
export interface StartResult {
  session_id: string;
  member_id: string;
  join_code: string;
  join_url: string;
  join_code_expires_at: string;
  /** A public room's page to read. Absent for a room that is not public. */
  public_url?: string;
  plan: string;
  room: RoomBlock;
  share_instructions: string;
}

/** bellman_rooms's structuredContent. */
export interface RoomsResult {
  rooms: RoomSummary[];
}

/** The surface kinds the server knows today. A kind the page predates still renders, by name. */
export type SurfaceKind = "text" | "link" | "diagram" | "connector" | "file" | "image" | "html" | "shape" | "frame" | "widget" | "board";

export interface Placement {
  x: number;
  y: number;
  w?: number;
  h?: number;
}

/** One item as `surfaceItem` (src/projections.ts) projects it, inside an envelope. */
export interface SurfaceItemWire {
  key: string;
  kind: SurfaceKind | string;
  title: string | null;
  body: string | null;
  ends: { from: string; to: string } | null;
  placement: Placement | null;
  blob: { id: string; bytes: number; type: string; name: string } | null;
  shape: { form: string; color: string; flip: boolean } | null;
  /** A widget's alone; absent from a server older than the kind. */
  widget?: { plugin: string; locality: string; owner: string; seat: string | null } | null;
  cursor: number;
  at: string;
}

export interface SurfaceBlock {
  cursor: number;
  items: Untrusted<SurfaceItemWire>[];
}

/** A task as bellman_task answers it (src/projections.ts, `taskView`): what a board draws as a card. */
export interface TaskWire {
  id: string;
  state: string;
  rev: number;
  task: Untrusted<{
    title: string;
    task: string;
    output: string;
    done_when: string;
    owner: { member_id: string; name: string } | null;
    evidence: string | null;
    note: string | null;
  }>;
}

/** bellman_surface's structuredContent, and the part of bellman_confirm's the canvas reads. */
export interface SurfaceResult {
  session_id: string;
  /** Every seat the account holds in the room, oldest first. Absent from bellman_confirm's result, which speaks for the seat it just made. */
  your_seats?: Seat[];
  room: SeatedRoomBlock;
  surface: SurfaceBlock;
}
