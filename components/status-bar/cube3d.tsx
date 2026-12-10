'use client';
import React, { useEffect, useRef } from 'react';

// A genuine Rubik's cube: 26 cubies with real slice-rotation mechanics. It
// scrambles with random moves, then visibly SOLVES itself by reversing the
// exact inverse sequence — no whole-cube-spin fake. Pure CSS 3D + rAF, no libs.

type Vec = [number, number, number];
type Mat = [Vec, Vec, Vec]; // columns: images of local x,y,z in world space

const IDENTITY: Mat = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1]
];

// rotation matrix for `axis` (0=x,1=y,2=z) at angle theta (radians)
function rotAxis(axis: number, th: number): Mat {
    const c = Math.cos(th), s = Math.sin(th);
    if (axis === 0) return [[1, 0, 0], [0, c, s], [0, -s, c]];
    if (axis === 1) return [[c, 0, -s], [0, 1, 0], [s, 0, c]];
    return [[c, s, 0], [-s, c, 0], [0, 0, 1]];
}

const mulMV = (m: Mat, v: Vec): Vec => [
    m[0][0] * v[0] + m[1][0] * v[1] + m[2][0] * v[2],
    m[0][1] * v[0] + m[1][1] * v[1] + m[2][1] * v[2],
    m[0][2] * v[0] + m[1][2] * v[1] + m[2][2] * v[2]
];

// columns of the product = a applied to each column of b
const mulMM = (a: Mat, b: Mat): Mat => [mulMV(a, b[0]), mulMV(a, b[1]), mulMV(a, b[2])];

const snap = (n: number) => (Math.abs(n) < 0.5 ? 0 : Math.sign(n));
const snapVec = (v: Vec): Vec => [snap(v[0]), snap(v[1]), snap(v[2])];
const snapMat = (m: Mat): Mat => [snapVec(m[0]), snapVec(m[1]), snapVec(m[2])];

// classic scheme: +y white, -y yellow, +z green, -z blue, +x red, -x orange
const FACE_COLORS: Record<string, string> = {
    px: '#e11d48',
    nx: '#f97316',
    py: '#f8fafc',
    ny: '#eab308',
    pz: '#22c55e',
    nz: '#3b82f6'
};

const Cube3D = ({ size = 18 }: { size?: number }) => {
    const hostRef = useRef<HTMLSpanElement>(null);

    useEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        // The host box is size×size, but a rotating cube's corners sweep a
        // circle of radius (√3/2)·edge ≈ 0.866·edge — 1.73× the edge in the
        // worst direction. Building the geometry at FIT of the box guarantees
        // the entire sweep (even mid-slice-rotation) stays inside the box, so
        // no clipping is possible in any ancestor either.
        const FIT = 0.52;
        const edge = size * FIT;
        const cubie = edge / 3;
        const gap = Math.max(1, edge * 0.035);
        const unit = cubie; // center-to-center distance incl. tiny gap
        host.innerHTML = '';
        host.style.perspective = `${size * 10}px`;

        const world = document.createElement('span');
        world.style.cssText = `display:block;position:relative;width:${size}px;height:${size}px;transform-style:preserve-3d;`;
        host.appendChild(world);

        type Cubie = {
            el: HTMLSpanElement;
            pos: Vec; // logical position in {-1,0,1}^3 (float during animation)
            orient: Mat;
        };
        const cubies: Cubie[] = [];

        const face = (color: string, transform: string) => {
            const f = document.createElement('span');
            const inner = cubie - gap;
            f.style.cssText = `position:absolute;width:${inner}px;height:${inner}px;left:${gap / 2}px;top:${gap / 2}px;background:${color};border-radius:1px;transform:${transform};backface-visibility:hidden;`;
            return f;
        };

        for (let x = -1; x <= 1; x++)
            for (let y = -1; y <= 1; y++)
                for (let z = -1; z <= 1; z++) {
                    if (x === 0 && y === 0 && z === 0) continue;
                    const el = document.createElement('span');
                    el.style.cssText = `position:absolute;left:${size / 2 - cubie / 2}px;top:${size / 2 - cubie / 2}px;width:${cubie}px;height:${cubie}px;transform-style:preserve-3d;`;
                    const inner = cubie - gap;
                    const h = inner / 2;
                    // local-frame faces, colored where the cubie starts exterior
                    el.appendChild(face(x === 1 ? FACE_COLORS.px : '#1e293b', `rotateY(90deg) translateZ(${h}px)`));
                    el.appendChild(face(x === -1 ? FACE_COLORS.nx : '#1e293b', `rotateY(-90deg) translateZ(${h}px)`));
                    el.appendChild(face(y === -1 ? FACE_COLORS.py : '#1e293b', `rotateX(90deg) translateZ(${h}px)`));
                    el.appendChild(face(y === 1 ? FACE_COLORS.ny : '#1e293b', `rotateX(-90deg) translateZ(${h}px)`));
                    el.appendChild(face(z === 1 ? FACE_COLORS.pz : '#1e293b', `translateZ(${h}px)`));
                    el.appendChild(face(z === -1 ? FACE_COLORS.nz : '#1e293b', `rotateY(180deg) translateZ(${h}px)`));
                    world.appendChild(el);
                    cubies.push({ el, pos: [x, y, z], orient: IDENTITY.map((c) => [...c]) as Mat });
                }

        const render = () => {
            for (const c of cubies) {
                const m = c.orient;
                // matrix3d is column-major: columns are images of x,y,z then translation
                const mat = `matrix3d(${m[0][0].toFixed(4)},${m[0][1].toFixed(4)},${m[0][2].toFixed(4)},0,${m[1][0].toFixed(4)},${m[1][1].toFixed(4)},${m[1][2].toFixed(4)},0,${m[2][0].toFixed(4)},${m[2][1].toFixed(4)},${m[2][2].toFixed(4)},0,0,0,0,1)`;
                // one coordinate system everywhere — positions and orientations
                // must orbit identically during slice rotations (no y-flip)
                c.el.style.transform = `translate3d(${(c.pos[0] * unit).toFixed(2)}px, ${(c.pos[1] * unit).toFixed(2)}px, ${(c.pos[2] * unit).toFixed(2)}px) ${mat}`;
            }
        };

        // whole-cube slow tilt so the 3D reads even between moves
        let tilt = 0;
        const tiltTick = () => {
            tilt += 0.12;
            world.style.transform = `rotateX(-26deg) rotateY(${34 + Math.sin(tilt / 90) * 10}deg)`;
        };

        type Move = { axis: number; layer: number; dir: number };
        const randomMove = (): Move => ({
            axis: Math.floor(Math.random() * 3),
            layer: [-1, 0, 1][Math.floor(Math.random() * 3)],
            dir: Math.random() < 0.5 ? 1 : -1
        });

        let raf = 0;
        let dead = false;
        const MOVE_MS = 420;
        const PAUSE_MS = 90;

        const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

        const animateMove = (mv: Move, done: () => void) => {
            const inLayer = cubies.filter((c) => Math.round(c.pos[mv.axis]) === mv.layer);
            const startPos = new Map(inLayer.map((c) => [c, [...c.pos] as Vec]));
            const startOrient = new Map(inLayer.map((c) => [c, c.orient.map((col) => [...col]) as Mat]));
            const t0 = performance.now();
            const total = (Math.PI / 2) * mv.dir;
            const step = (now: number) => {
                if (dead) return;
                const t = Math.min(1, (now - t0) / MOVE_MS);
                const th = total * easeInOut(t);
                const R = rotAxis(mv.axis, th);
                for (const c of inLayer) {
                    c.pos = mulMV(R, startPos.get(c)!);
                    c.orient = mulMM(R, startOrient.get(c)!);
                }
                tiltTick();
                render();
                if (t < 1) {
                    raf = requestAnimationFrame(step);
                } else {
                    for (const c of inLayer) {
                        c.pos = snapVec(c.pos);
                        c.orient = snapMat(c.orient);
                    }
                    render();
                    setTimeout(done, PAUSE_MS);
                }
            };
            raf = requestAnimationFrame(step);
        };

        // scramble a handful of moves, then solve by exact inversion — loop
        const runCycle = () => {
            if (dead) return;
            const scramble: Move[] = Array.from({ length: 6 }, randomMove);
            const sequence: Move[] = [
                ...scramble,
                ...[...scramble].reverse().map((m) => ({ axis: m.axis, layer: m.layer, dir: -m.dir as 1 | -1 }))
            ];
            let i = 0;
            const next = () => {
                if (dead) return;
                if (i >= sequence.length) {
                    setTimeout(runCycle, 700);
                    return;
                }
                animateMove(sequence[i++], next);
            };
            next();
        };
        render();
        tiltTick();
        runCycle();

        return () => {
            dead = true;
            cancelAnimationFrame(raf);
            host.innerHTML = '';
        };
    }, [size]);

    return <span ref={hostRef} className='inline-block shrink-0 align-middle' style={{ width: size, height: size }} aria-hidden />;
};

export default Cube3D;
