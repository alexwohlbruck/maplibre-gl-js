import {describe, test, expect, vi} from 'vitest';
import {Color} from '@maplibre/maplibre-gl-style-spec';
import {Context} from '../context.ts';
import {ProgramCache} from '../program_cache.ts';
import {ColorMode} from '../color_mode.ts';
import {SegmentVector} from '../../data/segment.ts';
import {OverscaledTileID} from '../../tile/tile_id.ts';
import {FillExtrusionStyleLayer} from '../../style/style_layer/fill_extrusion_style_layer.ts';
import {shaders} from '../../shaders/shaders.ts';
import {createNullGL} from '../../util/test/null_gl.ts';
import {createFrameRenderData, createTestCamera} from '../../util/test/util.ts';
import {drawFillExtrusion} from './draw_fill_extrusion.ts';

import type {FrameRenderContext} from '../../render/frame_render_context.ts';
import type {TileManager} from '../../tile/tile_manager.ts';
import type {EvaluationParameters} from '../../style/evaluation_parameters.ts';
import type {ZoomHistory} from '../../style/zoom_history.ts';

const COMPLETION_STATUS_KHR = 0x91B1;

/** A shaded extrusion layer of one tile, on a driver that answers each question about the link with the next of `links`. */
function createShadedExtrusion(links: boolean[]) {
    const gl = createNullGL();
    vi.mocked(gl.getExtension).mockImplementation(((name: string) => (name === 'KHR_parallel_shader_compile' ? {COMPLETION_STATUS_KHR} : null)) as any);
    vi.mocked(gl.getProgramParameter).mockImplementation((_program, pname) => (pname === COMPLETION_STATUS_KHR ? links.shift() ?? true : pname === gl.LINK_STATUS ? true : 0));
    vi.mocked(gl.getUniformLocation).mockImplementation((_program, name) => ({name}));

    const context = new Context(gl);
    const cache = new ProgramCache(context);
    const {projectedCamera} = createTestCamera({width: 512, height: 512});
    const shading = {
        shades: () => true,
        wallSource: () => null,
        setWallUniforms: vi.fn(),
        extrusionUniforms: () => ({
            'u_sun_shadow': 5, 'u_sun': [1, 2, 3], 'u_occlusion': 6, 'u_occlusion_strength': [1, 1], 'u_ground': [1, 1],
            'u_shadow_color': [1, 1, 1], 'u_lights': 7, 'u_light': [1, 1, 1, 1],
            'u_sun_matrix': new Float32Array(16), 'u_occlusion_matrix': new Float32Array(16),
            'u_light_height': 1, 'u_shade_strength': 1, 'u_shade_band': 1, 'u_shade_edge': 1, 'u_shade_edge_width': 1,
            'u_sun_tint': [1, 1, 1], 'u_sky_tint': [1, 1, 1], 'u_wall_rise': 1, 'u_roof_lift': 1,
            'u_unit_metres': 1, 'u_wall_origin': [1, 1],
        }),
    };
    const frameRenderContext = {
        context, projectedCamera, shading,
        currentPass: 'translucent',
        depthRangeFor3D: [0, 1],
        data: {...createFrameRenderData(), light: {anchor: 'viewport', position: [1.15, 210, 30], color: Color.white, intensity: 0.5}},
        colorModeForRenderPass: () => ColorMode.unblended,
        getTerrainDataForTile: () => null,
        getProjectionDataForTile: () => ({
            mainMatrix: new Float32Array(16), tileMercatorCoords: [0, 0, 1, 1], clippingPlane: [0, 0, 0, 0], tileOrigin: [0, 0, 0, 0], tileOriginPosition: [0, 0],
            projectionTransition: 0, fallbackMatrix: new Float32Array(16),
        }),
        useProgram: (name: string, _configuration: unknown, _forceSimple: boolean, defines: string[]) => cache.getProgram({
            name, defines,
            projectionShaderVariant: {name: 'mercator', define: '#define PROJECTION_MERCATOR', prelude: shaders.projectionMercator},
            showOverdrawInspector: false,
            useTerrain: false,
        }),
    } as any as FrameRenderContext;

    const layer = new FillExtrusionStyleLayer({id: 'buildings', type: 'fill-extrusion', source: 'source'} as any, {});
    layer.recalculate({zoom: 16, zoomHistory: {} as ZoomHistory} as EvaluationParameters, []);

    const buffer = () => ({bind: vi.fn(), enableAttributes: vi.fn(), setVertexAttribPointers: vi.fn(), attributes: []});
    const bucket = {
        programConfigurations: {get: () => null},
        layoutVertexBuffer: buffer(),
        indexBuffer: buffer(),
        segments: SegmentVector.simpleSegment(0, 0, 3, 1),
    };
    const tileID = new OverscaledTileID(16, 0, 16, 0, 0);
    const tileManager = {getTile: () => ({tileID, getBucket: () => bucket})} as any as TileManager;
    const draw = () => drawFillExtrusion(tileManager, layer, [tileID], frameRenderContext);
    return {gl, context, shading, draw};
}

describe('drawFillExtrusion', () => {
    test('a shaded program that links while its tile is being drawn waits for the next frame', () => {
        const {gl, context, shading, draw} = createShadedExtrusion([false, true]);

        draw();
        expect(gl.drawElements).not.toHaveBeenCalled();
        expect(context.programsPending).toBe(true);

        draw();
        expect(gl.drawElements).toHaveBeenCalledTimes(1);
        expect(shading.setWallUniforms).toHaveBeenCalledTimes(1);
        expect(gl.uniform3f).toHaveBeenCalledWith({name: 'u_sun'}, 1, 2, 3);
    });
});
