import {beforeAll, describe, test, expect, vi} from 'vitest';
import {FillExtrusionBucket} from './fill_extrusion_bucket.ts';
import {FillExtrusionStyleLayer} from '../../style/style_layer/fill_extrusion_style_layer.ts';
import {type CreateBucketParameters, createPopulateOptions, getFeaturesFromLayer, loadVectorTile} from '../../../test/unit/lib/tile.ts';

import type {LayerSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {EvaluationParameters} from '../../style/evaluation_parameters.ts';
import type {ZoomHistory} from '../../style/zoom_history.ts';
import type {BucketParameters} from '../bucket.ts';
import type {VectorTileLayerLike} from '@maplibre/vt-pbf';

function createFillExtrusionBucket({id, layout, paint, globalState, availableImages}: CreateBucketParameters): FillExtrusionBucket {
    const layer = new FillExtrusionStyleLayer({
        id,
        type: 'fill-extrusion',
        layout,
        paint
    } as LayerSpecification, globalState);
    layer.recalculate({zoom: 0, zoomHistory: {} as ZoomHistory} as EvaluationParameters,
        availableImages);

    return new FillExtrusionBucket({layers: [layer]} as BucketParameters<FillExtrusionStyleLayer>);
}

describe('FillExtrusionBucket', () => {
    let sourceLayer: VectorTileLayerLike;
    beforeAll(() => {
        // Load fill extrusion features from fixture tile.
        sourceLayer = loadVectorTile().layers.water;
    });

    test('FillExtrusionBucket fill-pattern with global-state', () => {
        const availableImages = [];
        const bucket = createFillExtrusionBucket({id: 'test',
            paint: {'fill-extrusion-pattern': ['coalesce', ['get', 'pattern'], ['global-state', 'pattern']]},
            globalState: {pattern: 'test-pattern'},
            availableImages
        });

        bucket.populate(getFeaturesFromLayer(sourceLayer), createPopulateOptions(availableImages), undefined);

        expect(bucket.features.length).toBeGreaterThan(0);
        expect(bucket.features[0].patterns).toEqual({
            test: {min: 'test-pattern', mid: 'test-pattern', max: 'test-pattern'}
        });
    });

    test('FillExtrusionBucket populates vertices with fill-extrusion-rounded-corner-distance layout property', () => {
        const bucketWithoutRounding = createFillExtrusionBucket({
            id: 'test-no-rounding',
            layout: {'fill-extrusion-rounded-corner-distance': 0},
            paint: {'fill-extrusion-height': 10}
        });
        const bucketWithRounding = createFillExtrusionBucket({
            id: 'test-rounding',
            layout: {'fill-extrusion-rounded-corner-distance': 5},
            paint: {'fill-extrusion-height': 10}
        });

        const features = getFeaturesFromLayer(sourceLayer);
        const populateOptions = createPopulateOptions([]);

        bucketWithoutRounding.populate(features, populateOptions, {x: 0, y: 0, z: 14} as any);
        bucketWithRounding.populate(features, populateOptions, {x: 0, y: 0, z: 14} as any);

        expect(bucketWithoutRounding.layoutVertexArray.length).toBeGreaterThan(0);
        expect(bucketWithRounding.layoutVertexArray.length).toBeGreaterThan(bucketWithoutRounding.layoutVertexArray.length);
    });

    test('FillExtrusionBucket stands a fill-extrusion-ground center layer level at its anchor', () => {
        const context = {createVertexBuffer: () => ({})} as any;
        const slope = (x: number, y: number) => x + 2 * y;
        const elevations = (ground: string) => {
            const bucket = createFillExtrusionBucket({id: ground, layout: {'fill-extrusion-ground': ground}, paint: {'fill-extrusion-height': 10}});
            bucket.populate(getFeaturesFromLayer(sourceLayer), createPopulateOptions([]), {x: 0, y: 0, z: 14} as any);
            bucket.updateAnchorElevations(context, 'dem', () => slope);
            const anchors = bucket.centroidVertexArray.int16;
            const values = bucket.anchorElevationArray.float32;
            return Array.from({length: bucket.centroidVertexArray.length}, (_, i) => ({x: anchors[i * 2], y: anchors[i * 2 + 1], lowest: values[i * 2], highest: values[i * 2 + 1]}));
        };

        const footprint = elevations('footprint');
        expect(footprint.some(({lowest, highest}) => highest > lowest)).toBe(true);
        for (const {x, y, lowest, highest} of elevations('center')) {
            expect(x % 8).toBe(0);
            expect(y % 8).toBe(0);
            expect(lowest).toBe(slope(x, y));
            expect(highest).toBe(lowest - 2);
        }
    });

    test('FillExtrusionBucket uploads its ground again only when an anchor\'s ground has moved', () => {
        const uploads = vi.fn();
        const context = {createVertexBuffer: () => ({updateData: uploads})} as any;
        const bucket = createFillExtrusionBucket({id: 'ground', paint: {'fill-extrusion-height': 10}});
        bucket.populate(getFeaturesFromLayer(sourceLayer), createPopulateOptions([]), {x: 0, y: 0, z: 14} as any);
        const slope = (x: number, y: number) => x + 2 * y;

        bucket.updateAnchorElevations(context, 'dem', () => slope);
        expect(bucket.anchorElevationRevision).toBe(1);

        // The same ground under another name, to within rounding.
        bucket.updateAnchorElevations(context, 'dem again', () => (x, y) => slope(x, y) + 1e-4);
        expect(bucket.anchorElevationKey).toBe('dem again');
        expect(bucket.anchorElevationRevision).toBe(1);
        expect(uploads).not.toHaveBeenCalled();

        const before = bucket.anchorElevationArray.float32.slice();
        bucket.updateAnchorElevations(context, 'raised', () => (x, y) => slope(x, y) + 5);
        expect(bucket.anchorElevationRevision).toBe(2);
        expect(uploads).toHaveBeenCalledTimes(1);
        expect(Array.from(bucket.anchorElevationArray.float32)).toEqual(Array.from(before, v => v + 5));
    });
});
