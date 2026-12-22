import { z } from 'zod';

/**
 * A blocking file: a rough 3D layout of one shot (camera, figures, set pieces), rendered offline into a grey
 * mannequin frame that the shot's keyframe gets as its layout reference (shot `layout`, ADR 0011).
 *
 * Units are metres. y is up, the floor is y = 0. x is to the right and z towards the viewer when looking from the
 * default camera, which stands on +z and looks towards -z. Angles are in degrees.
 */

const vec3 = z.tuple([z.number(), z.number(), z.number()]);
const vec2 = z.tuple([z.number(), z.number()]);

const EASE = z.enum(['linear', 'in', 'out', 'inout']);

/** A camera key: where the camera is at time t (seconds); fields left out keep their previous value. */
export const CameraMove = z
  .object({
    t: z.number().positive(),
    position: vec3.optional(),
    lookAt: vec3.optional(),
    lens: z.number().min(8).max(400).optional(),
    roll: z.number().min(-90).max(90).optional(),
    /** How the move into this key accelerates (default inout: starts and stops smoothly). */
    ease: EASE.default('inout'),
  })
  .strict();

export const BlockingCamera = z
  .object({
    /** Where the lens is. */
    position: vec3,
    /** The point at the centre of the frame. */
    lookAt: vec3,
    /** Focal length in mm on a full-frame (36x24 mm) sensor: 24 wide, 35 normal-wide, 50 normal, 85 portrait. */
    lens: z.number().min(8).max(400).default(35),
    /** Camera roll (dutch angle), positive tilts the horizon clockwise. */
    roll: z.number().min(-90).max(90).default(0),
    /** Keys for a moving camera (a motion reference clip, ADR 0012); the fields above are its state at t = 0. */
    moves: z.array(CameraMove).default([]),
  })
  .strict();

const arm = z.object({ pitch: z.number().optional(), roll: z.number().optional(), elbow: z.number().optional() }).strict();
const leg = z.object({ pitch: z.number().optional(), roll: z.number().optional(), knee: z.number().optional() }).strict();

export const POSES = ['stand', 'walk', 'run', 'sit', 'kneel', 'point', 'raise-hand', 'arms-raised', 'reach', 'arms-crossed', 'lie'] as const;
export type PoseName = (typeof POSES)[number];

/** Joint angles: arms and legs hang straight down at 0; pitch swings the limb forward, roll out to the side. */
export const PoseOverrides = z
  .object({
    leftArm: arm.optional(),
    rightArm: arm.optional(),
    leftLeg: leg.optional(),
    rightLeg: leg.optional(),
    /** Upper body bent forward (negative: leaning back). */
    lean: z.number().optional(),
    /** Head turned to the figure's left (negative: right). */
    headYaw: z.number().optional(),
    /** Head tipped down (negative: up). */
    headPitch: z.number().optional(),
  })
  .strict();
export type PoseOverrides = z.infer<typeof PoseOverrides>;

/**
 * A figure key: where the figure is at time t. A figure that travels between keys walks (runs above 2.5 m/s),
 * facing the way it goes unless the figure has a fixed `facing`; at a key it takes the key's pose, if any.
 */
export const FigureMove = z
  .object({
    t: z.number().positive(),
    to: z.union([vec2, vec3]).optional(),
    pose: z.enum(POSES).optional(),
    joints: PoseOverrides.optional(),
    ease: EASE.default('inout'),
  })
  .strict();
export type FigureMove = z.infer<typeof FigureMove>;

export const BlockingFigure = z
  .object({
    /** A name to refer to this figure (facing: <id>); defaults to the character id. */
    id: z.string().optional(),
    /** The character this mannequin stands in for (in the scene cast). Unset: an extra, drawn grey. */
    character: z.string().optional(),
    /** Floor position [x, z], or [x, y, z] to stand on something (a step, a cart). */
    at: z.union([vec2, vec3]),
    /**
     * Which way the figure faces: degrees (0 faces +z, towards the default camera; 90 faces +x), 'camera', a point
     * [x, z], or another figure's id. Unset: towards the camera, or the way it travels while it moves.
     */
    facing: z.union([z.number(), z.literal('camera'), vec2, z.string()]).optional(),
    /** Standing height in metres. Unset: the character's `proportions.height`, else 1.8. */
    height: z.number().min(0.3).max(10).optional(),
    /** Shoulder width and limb thickness relative to an average build. Unset: the character's, else 1. */
    build: z.number().min(0.5).max(2.5).optional(),
    /** Head size relative to a human's (a beast's big head: 1.6). Unset: the character's, else 1. */
    head: z.number().min(0.5).max(3).optional(),
    pose: z.enum(POSES).default('stand'),
    /** Per-joint corrections on top of the pose. */
    joints: PoseOverrides.optional(),
    /** Keys for a moving figure (a motion reference clip, ADR 0012). */
    moves: z.array(FigureMove).default([]),
  })
  .strict();
export type BlockingFigure = z.infer<typeof BlockingFigure>;

export const BlockingProp = z
  .object({
    /** What it stands for, for the people reading the file (not drawn, not sent to the model). */
    label: z.string().optional(),
    shape: z.enum(['box', 'cylinder', 'sphere', 'cone']),
    /** The centre of its base: [x, z] on the floor or [x, y, z]. */
    at: z.union([vec2, vec3]),
    /** box: [width (x), height (y), depth (z)]. */
    size: vec3.optional(),
    /** cylinder, sphere, cone. */
    radius: z.number().positive().optional(),
    /** cylinder, cone. */
    height: z.number().positive().optional(),
    /** Turn about the vertical axis. */
    yaw: z.number().default(0),
    tone: z.enum(['light', 'mid', 'dark']).default('mid'),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.shape === 'box' && !p.size) ctx.addIssue({ code: 'custom', path: ['size'], message: 'a box needs size [w, h, d]' });
    if (p.shape !== 'box' && !p.radius) ctx.addIssue({ code: 'custom', path: ['radius'], message: `a ${p.shape} needs radius` });
    if ((p.shape === 'cylinder' || p.shape === 'cone') && !p.height) ctx.addIssue({ code: 'custom', path: ['height'], message: `a ${p.shape} needs height` });
  });
export type BlockingProp = z.infer<typeof BlockingProp>;

export const Blocking = z
  .object({
    /** Free text for the people reading the file. */
    note: z.string().optional(),
    camera: BlockingCamera,
    /** Length of the motion reference clip in seconds. Unset: the last key's time (a still if there are no keys). */
    duration: z.number().positive().max(30).optional(),
    /** Floor grid: false for no floor (a shot in space). */
    floor: z.boolean().default(true),
    figures: z.array(BlockingFigure).default([]),
    props: z.array(BlockingProp).default([]),
  })
  .strict()
  .superRefine((b, ctx) => {
    const ids = new Set<string>();
    b.figures.forEach((f, i) => {
      const fid = f.id ?? f.character;
      if (fid && ids.has(fid)) ctx.addIssue({ code: 'custom', path: ['figures', i, 'id'], message: `duplicate figure id '${fid}'` });
      if (fid) ids.add(fid);
    });
    const increasing = (ts: number[], path: (string | number)[]) => {
      ts.forEach((t, k) => {
        if (k > 0 && t <= ts[k - 1]!) ctx.addIssue({ code: 'custom', path: [...path, k, 't'], message: 'move times must increase' });
        if (b.duration !== undefined && t > b.duration) ctx.addIssue({ code: 'custom', path: [...path, k, 't'], message: `move at ${t}s is after the end (duration ${b.duration}s)` });
      });
    };
    increasing(b.camera.moves.map((m) => m.t), ['camera', 'moves']);
    b.figures.forEach((f, i) => increasing(f.moves.map((m) => m.t), ['figures', i, 'moves']));
    b.figures.forEach((f, i) => {
      if (typeof f.facing === 'string' && f.facing !== 'camera' && !ids.has(f.facing))
        ctx.addIssue({ code: 'custom', path: ['figures', i, 'facing'], message: `facing '${f.facing}' is not 'camera' or a figure id (${[...ids].join(', ') || 'none'})` });
    });
  });
export type Blocking = z.infer<typeof Blocking>;

/**
 * The blocking as it goes into a render request (and so into its key): for a still blocking, the fields that came
 * with moving blockings (empty `moves`, an unset `facing`, which means the camera when nothing moves) are left out,
 * so the keys of still blockings are the ones they had before (ADR 0012). Any later optional field must likewise stay
 * out of the request when unset.
 */
export function keySpec(b: Blocking): Blocking {
  // Moving blockings came with the fields below and keep them; a still one is keyed as it was before they existed.
  if (b.camera.moves.length || b.figures.some((f) => f.moves.length)) return b;
  const { moves: camMoves, ...camera } = b.camera;
  return {
    ...b,
    camera: (camMoves.length ? { ...camera, moves: camMoves } : camera) as Blocking['camera'],
    figures: b.figures.map((f) => {
      const { moves, ...rest } = f;
      if (moves.length) return f;
      return { ...rest, facing: rest.facing ?? 'camera' } as BlockingFigure;
    }),
  };
}

/** A figure's body: its own fields, else the defaults (the project fills characters' proportions in first). */
export const dims = (f: { height?: number | undefined; build?: number | undefined; head?: number | undefined }) => ({ height: f.height ?? 1.8, build: f.build ?? 1, head: f.head ?? 1 });

/** The mannequin colours, in figure order. Named, so the keyframe prompt can say which mannequin is whom. */
export const FIGURE_COLOURS: Array<{ name: string; rgb: [number, number, number] }> = [
  { name: 'orange', rgb: [222, 128, 40] },
  { name: 'blue', rgb: [55, 120, 215] },
  { name: 'green', rgb: [70, 170, 80] },
  { name: 'magenta', rgb: [200, 70, 200] },
  { name: 'yellow', rgb: [225, 200, 45] },
  { name: 'cyan', rgb: [40, 190, 215] },
];
export const EXTRA_COLOUR = { name: 'white', rgb: [235, 235, 235] as [number, number, number] };

/** The colour of each figure: characters take the palette in order of first appearance, extras are white. */
export function figureColours(b: Blocking): Array<{ name: string; rgb: [number, number, number] }> {
  const order: string[] = [];
  for (const f of b.figures) if (f.character && !order.includes(f.character)) order.push(f.character);
  return b.figures.map((f) => (f.character ? FIGURE_COLOURS[order.indexOf(f.character) % FIGURE_COLOURS.length]! : EXTRA_COLOUR));
}
