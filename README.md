# Cookie Cutter

A free, phone-friendly web app that turns a drawing or a picture into a 3D-printable cookie cutter.

1. **Picture**: take a photo of a drawing, or pick any picture from the gallery.
2. **Shape**: the app traces the outside shape. Drawings are traced from the dark lines (small gaps are closed for you); photos have their background removed by a free AI model that runs on the phone (BRIA RMBG-1.4, downloaded once, about 44 MB). A Smoothness slider trades exactness for clean curves.
3. **Cutter**: set the longest side in inches or mm (capped to fit a Bambu A1 Mini, 180 mm bed), preview in 3D and download a watertight STL.

Default cutter: 13 mm tall, 0.8 mm cutting edge tapering to 1.4 mm at the rim, flat 3 mm rim, 1.8 mm thick. All adjustable under "Cutter shape (advanced)". The STL comes out ready to print, rim down, no supports.

Everything runs in the browser; nothing is uploaded. It installs to the home screen and works offline after the first visit.

## Develop

```
npm install
npm run dev      # local dev server
npm run build    # type check + production build into dist/
```

Pushing to `main` deploys to GitHub Pages through `.github/workflows/pages.yml` (Settings > Pages > Source: GitHub Actions).
