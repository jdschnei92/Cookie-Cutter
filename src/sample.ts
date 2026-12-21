// A marker drawing of a gingerbread person on slightly shadowed paper, for trying the app.
export function drawSample(): HTMLCanvasElement {
  const W = 900, H = 1000;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  const bg = g.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#f4f1ea');
  bg.addColorStop(1, '#d9d4ca');
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  // outline: head circle + body built from a polar-ish path
  const pts: [number, number][] = [];
  const add = (x: number, y: number) => pts.push([x, y]);
  const cx = 450;
  // head (arc from left neck to right neck over the top)
  for (let a = 222; a >= -42; a -= 4) {
    const r = (a * Math.PI) / 180;
    add(cx + 125 * Math.cos(r + Math.PI), 230 - 125 * Math.sin(r));
  }
  const arm = (side: 1 | -1) => {
    const s = side;
    add(cx + s * 95, 345);
    add(cx + s * 230, 360);
    for (let a = -90; a <= 90; a += 10) {
      const r = (a * Math.PI) / 180;
      add(cx + s * (260 + 52 * Math.cos(r)), 412 + 52 * Math.sin(r));
    }
    add(cx + s * 230, 464);
    add(cx + s * 120, 470);
  };
  arm(1);
  // right leg
  add(cx + 130, 640);
  add(cx + 190, 800);
  for (let a = 0; a <= 180; a += 12) {
    const r = (a * Math.PI) / 180;
    add(cx + 145 + 55 * Math.cos(r), 820 + 55 * Math.sin(r));
  }
  add(cx + 60, 790);
  add(cx, 690);
  add(cx - 60, 790);
  for (let a = 0; a <= 180; a += 12) {
    const r = (a * Math.PI) / 180;
    add(cx - 145 + 55 * Math.cos(r), 820 + 55 * Math.sin(r));
  }
  add(cx - 190, 800);
  add(cx - 130, 640);
  // left arm (reverse order)
  const left: [number, number][] = [];
  const start = pts.length;
  arm(-1);
  left.push(...pts.splice(start).reverse());
  pts.push(...left);
  g.strokeStyle = '#1b1b1f';
  g.lineCap = g.lineJoin = 'round';
  g.lineWidth = 9;
  g.beginPath();
  // smooth through points with slight hand wobble
  pts.forEach(([x, y], i) => {
    const jx = x + rnd() * 3, jy = y + rnd() * 3;
    if (i === 0) g.moveTo(jx, jy);
    else {
      const [px, py] = pts[i - 1];
      g.quadraticCurveTo(px, py, (px + jx) / 2, (py + jy) / 2);
    }
  });
  g.closePath();
  g.stroke();
  // face and buttons (inner details: ignored by the outline cutter)
  g.lineWidth = 7;
  g.fillStyle = '#1b1b1f';
  for (const [x, y, r] of [[cx - 45, 210, 14], [cx + 45, 210, 14], [cx, 420, 13], [cx, 500, 13], [cx, 580, 13]]) {
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }
  g.beginPath();
  g.arc(cx, 235, 42, 0.2 * Math.PI, 0.8 * Math.PI);
  g.stroke();
  return c;
}
