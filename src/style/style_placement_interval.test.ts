import {describe, test, expect, afterEach} from 'vitest';
import {Style} from './style.ts';
import {StubMap, createTestCamera} from '../util/test/util.ts';
import {restoreNow, setNow} from '../util/time_control.ts';
import {createMapStore} from '../ui/map_state.ts';

describe('Map#setPlacementInterval floor', () => {
    afterEach(() => restoreNow());

    function placedStyle() {
        const camera = createTestCamera({minZoom: 0, maxZoom: 22, minPitch: 0, maxPitch: 60, renderWorldCopies: true, width: 512, height: 512});
        const map = new StubMap() as any;
        const style = new Style(map, createMapStore());
        style._setProjectionInternal('mercator');
        const place = () => style._updatePlacement(camera.projectedCamera, camera.context.worldCoordinateHelper, false, 100, false);
        setNow(1000);
        place();
        return {map, style, place};
    }

    test('a changed view places again once the fade has passed', () => {
        const {style, place} = placedStyle();
        const first = style.pauseablePlacement;
        setNow(1500);
        style._symbolPlacementTriggered = true;
        place();
        expect(style.pauseablePlacement).not.toBe(first);
    });

    test('with a floor set, it waits until the floor has passed', () => {
        const {map, style, place} = placedStyle();
        const first = style.pauseablePlacement;
        map._placementInterval = 800;
        setNow(1500);
        style._symbolPlacementTriggered = true;
        place();
        expect(style.pauseablePlacement).toBe(first);
        setNow(1900);
        place();
        expect(style.pauseablePlacement).not.toBe(first);
    });
});
