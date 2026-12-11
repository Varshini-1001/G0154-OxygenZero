# OXYGEN ZERO (G0154)

A five-level 2D survival game set in a failing underwater research station.
Plain HTML5, CSS3 and vanilla JavaScript. No React, no Vite, no Node, no backend, no build step.

## Files

```
index.html        the page; loads style.css and script.js by relative path
style.css         all styles: fonts, buttons, menus, play screen, HUD
script.js         the whole game in one file, in labelled sections
assets/
  favicon.svg
  fonts/          five .woff2 font files used by style.css
README.md
```

`script.js` sections, in order: shared numbers, collision, player, oxygen system, input, effects,
platforms, hazards, objects, the five levels, scoring, drawing, sound, game engine, saving,
menu backdrop, icons, interface (menus, HUD, screens, touch controls).

All graphics are drawn on the canvas in code and all sound is synthesised with the Web Audio API,
so there are no image or audio files to go missing.

## Run it locally

Double-click `index.html`. That is all. It also works from any static web server.

## Deploy to Vercel

1. Put these files in a GitHub repository, with `index.html` at the top level of the repository.
2. On vercel.com choose Add New, then Project, and import the repository.
3. Framework Preset: **Other**. Leave Build Command, Output Directory and Install Command empty.
   With no build command and no `public` folder, Vercel serves the repository root as it is.
4. Click Deploy. The site opens at `your-project.vercel.app`.

From a terminal instead: run `npx vercel --prod` inside this folder and accept the defaults.

Do not add a `package.json` or a `public` folder: either one changes what Vercel builds or serves.

## Controls

| Action | Keyboard | Touch |
| --- | --- | --- |
| Move | A / D or Left / Right | arrow buttons |
| Jump | Space (also W or Up) | large jump button |
| Run | hold Shift | run button (tap to switch on and off) |
| Interact | E (hold at stations and panels) | interact button |
| Pause | Esc | pause button in the HUD |
| Restart level | R | Restart Level in the pause menu |

## The oxygen system

Oxygen starts at 100% (64% in the first level, as part of the tutorial) and drains every second.
Rates before each level's multiplier:

| Activity | Drain |
| --- | --- |
| Standing still | 1.0% per second |
| Walking | 1.8% per second |
| Working on a panel or station | 2.2% per second |
| Running | 3.4% per second |
| Helmet under water | 6.0% per second |
| Inside toxic gas | 15.0% per second |
| Inside a safe breathing zone | the above multiplied by 0.3 |

Capsules restore 12%, tanks 30%, stations 35 to 40% per charge. Warning states: Stable (100-70),
Caution (69-40), Critical (39-20), Emergency (19-1), Oxygen Zero (game over).

## Levels

1. **The Breached Lab**: movement, oxygen, a refill station, an access card, a control panel.
2. **Flooded Corridor**: rising water, moving platforms, two switches, a timed door, a countdown.
3. **Toxic Reactor**: toxic gas, ventilation controls, safe zones under leaking oxygen pipes, collapsing plates.
4. **The Collapsing Station**: falling debris, a moving wall and a crusher, fast flooding, three stabilizers, a countdown.
5. **Oxygen Zero: Final Escape**: everything combined, ending with the escape elevator.

## Saving

LocalStorage keeps unlocked and completed levels, best scores and times, stars, achievements,
sound settings and the latest played level. Settings has Reset progress with a confirmation.
