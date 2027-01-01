// One short journey from a folded stack to a trail. The SVG itself is the complete, static end state. Everything is at rest
// within five seconds (WCAG 2.2.2), but for the storm, which the reader switches on and off.
import { gsap } from 'gsap';
import { CustomEase } from 'gsap/CustomEase';

gsap.registerPlugin(CustomEase);

/** Separate the three sheets, trace the trail and let the reader replay it. */
export function illustrate(art: HTMLElement, signal: AbortSignal) {
    const replay = art.querySelector('button')!;
    const style = getComputedStyle(art);
    const ease = CustomEase.create('map', style.getPropertyValue('--ease').split('(')[1].split(')')[0]);
    const step = parseFloat(style.getPropertyValue('--t-screen')) / 1000;
    const timeline = gsap.timeline({ defaults: { duration: step, ease } });
    const lift = { repeat: 1, yoyo: true };
    const trail = art.querySelector('.footpath');
    const walker = art.querySelector('.walker');
    const north = art.querySelector<HTMLInputElement>('.north')!;
    const flag = art.querySelector('.summit-flag')!;
    const cloth = flag.querySelector('.pennant')!;
    const still = cloth.getAttribute('d')!;
    const wind = { phase: 0, strength: 1 };
    let atSummit = false;
    // A wave travels from the fixed seam to the forked tip. Both hems follow the same curve.
    const flutter = gsap.to(wind, {
        paused: true,
        phase: Math.PI * 2,
        duration: step * 6,
        repeat: -1,
        ease: 'none',
        onUpdate() {
            const { phase, strength } = wind;
            const a = Math.sin(phase) * 3 * strength;
            const b = Math.sin(phase - 2) * 4 * strength;
            const tip = Math.sin(phase - 4) * 2.5 * strength;
            cloth.setAttribute(
                'd',
                `M267 36C277 ${36 + a} 287 ${36 + b} 297 ${36 + tip}l-7 8 7 8C287 ${52 + b} 277 ${52 + a} 267 52Z`,
            );
        },
    });
    // Soon after the climb the wind drops, and the flag is still mid-wave.
    const calm = gsap.fromTo(
        flutter,
        { timeScale: 1 },
        { timeScale: 0, delay: step * 4, duration: step * 3, ease, paused: true, immediateRender: false },
    );
    // The cloth catches the gust before it tears free. The pole stays put until the flag is out of sight.
    const flight = gsap
        .timeline({ paused: true, defaults: { duration: step, ease }, onComplete: syncFlutter })
        .to(wind, { strength: 2.5 })
        .fromTo(flutter, { timeScale: 1 }, { timeScale: 3, immediateRender: false }, '<')
        .to(cloth, { svgOrigin: '282 44', x: 272, rotation: 375, duration: step * 3.5, ease: 'none' })
        .to(cloth, { y: -46, duration: step * 1.75, repeat: 1, yoyo: true }, '<')
        .to(flag, { opacity: 0 }, `-=${step * 0.6}`);
    const rise = gsap.fromTo(
        flag,
        { y: 7, opacity: 0 },
        {
            y: 0,
            opacity: 1,
            duration: step,
            ease,
            paused: true,
            onComplete() {
                if (north.checked) blow();
            },
        },
    );
    /** The gust takes the flag, also one that the calm had put to rest. */
    function blow() {
        calm.pause();
        flight.restart();
        syncFlutter();
    }
    function syncFlutter() {
        flutter.paused(!atSummit || !art.classList.contains('in-view') || flight.progress() === 1);
    }
    function plant() {
        atSummit = true;
        flight.pause(0);
        rise.restart();
        flutter.timeScale(1);
        calm.restart(true);
        syncFlutter();
    }
    // A full climb is one SVG unit. Pixel rounding would jump straight from the start to the summit.
    const walk = { duration: step * 5, ease: 'none', autoRound: false };
    timeline
        .set(trail, { strokeDashoffset: 1 })
        .to(art.querySelector('.landscape'), { y: 48, ...lift })
        .to(art.querySelector('.grid-sheet'), { y: -48, ...lift }, 0)
        .to(art.querySelector('.clouds'), { x: -14, ...lift }, 0)
        .set(walker, { opacity: 1 })
        .to(trail, { strokeDashoffset: 0, ...walk })
        .to(walker, { strokeDashoffset: -1, ...walk }, '<')
        .call(plant)
        .to(walker, { opacity: 0 });
    // Unchecking sends the front past the valley. Let the loops run until the water has drained.
    const drained = gsap.delayedCall(step * 7, () => art.classList.remove('clearing')).pause();
    north.addEventListener(
        'change',
        () => {
            art.classList.toggle('clearing', !north.checked);
            if (north.checked) {
                drained.pause();
                if (atSummit && !rise.isActive()) blow();
            } else {
                drained.restart(true);
                if (atSummit) plant();
            }
        },
        { signal },
    );
    replay.hidden = false;
    replay.addEventListener(
        'click',
        () => {
            atSummit = false;
            flight.pause(0);
            rise.pause(0);
            calm.pause();
            syncFlutter();
            timeline.restart();
        },
        { signal },
    );
    signal.addEventListener('abort', () => {
        drained.kill();
        art.classList.remove('clearing');
        flight.revert();
        calm.kill();
        rise.revert();
        flutter.kill();
        cloth.setAttribute('d', still);
        timeline.revert();
        replay.hidden = true;
    });
    return syncFlutter;
}
