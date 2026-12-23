# Cruise — Milestone 1

## Core loop
Drive the same 1969 Mustang Mach 1 for as long as possible. Free-roam Peninsula State Park, manage grip and damage, repair at the roadside bay, and keep the run alive. A totaled car ends the run with a summary (miles, time, top speed, wreck cause) and a one-click fresh Mustang.

## Milestone 1 scope
Playable vertical slice: Peninsula State Park free-roam at 1:1 scale (Shore Road / coastal pavement plus Sunset Bike Route rally gravel), stylized Art of Rally world, hero Mustang with first-person cockpit, per-wheel RWD physics, collisions and detachable damage, three cameras, four transmissions, GRID-style HUD, time-of-day and biome weather, stub radio + CB CH 19. Other launch maps and cars are locked for later milestones.

## Performance budget
Target 60 FPS on desktop and phones. Low draw calls via instanced foliage/grass, chunked terrain, throttled mirror render targets (256×128, half-rate on mobile), capped particles/skids, ACES + PMREM without heavy post stacks. Mobile uses lower shadow map size, fewer grass blades, and simpler weather particles.
