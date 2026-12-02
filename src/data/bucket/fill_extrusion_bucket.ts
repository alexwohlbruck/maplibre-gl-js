import {FillExtrusionLayoutArray, PosArray, StructArrayLayout2f8} from '../array_types.g.ts';
import {members as layoutAttributes, anchorElevationAttributes, centroidAttributes} from './fill_extrusion_attributes.ts';
import {anchorElevation, GROUND_CLEARANCE, terrainAnchor, type ExtrusionGround} from './fill_extrusion_anchor.ts';
import {type Segment, SegmentVector} from '../segment.ts';
import {ProgramConfigurationSet} from '../program_configuration.ts';
import {TriangleIndexArray} from '../index_array_type.ts';
import {isBoundaryEdge, isEntirelyOutside} from '../extent_bounds.ts';
import {VectorTileFeature} from '@mapbox/vector-tile';
import {classifyRings} from '@maplibre/maplibre-gl-style-spec';
const EARCUT_MAX_RINGS = 500;
import {register} from '../../util/web_worker_transfer.ts';
import {hasPattern, addPatternDependencies} from './pattern_bucket_features.ts';
import {loadGeometry} from '../load_geometry.ts';
import {toEvaluationFeature} from '../evaluation_feature.ts';
import {EvaluationParameters} from '../../style/evaluation_parameters.ts';
import {subdividePolygon, subdivideVertexLine} from '../../render/subdivision.ts';
import {fillLargeMeshArrays} from '../../render/fill_large_mesh_arrays.ts';
import {getTileUnitsForMeters, roundPolygonCornersIfNeeded, roundedWallNormals} from './round_polygon_corners.ts';

import type {CanonicalTileID} from '../../tile/tile_id.ts';
import type {
    Bucket,
    BucketParameters,
    BucketFeature,
    BucketDependencyParameters,
    IndexedFeature,
    PopulateParameters
} from '../bucket.ts';
import type {FillExtrusionStyleLayer} from '../../style/style_layer/fill_extrusion_style_layer.ts';
import type {Context} from '../../webgl/context.ts';
import type {IndexBuffer} from '../../webgl/index_buffer.ts';
import type {VertexBuffer} from '../../webgl/vertex_buffer.ts';
import type Point from '@mapbox/point-geometry';
import type {FeatureStates} from '../../source/source_state.ts';
import type {ImagePosition} from '../../render/image_atlas.ts';
import type {SubdivisionGranularitySetting} from '../../render/subdivision_granularity_settings.ts';
import type {VectorTileLayerLike} from '@maplibre/vt-pbf';
import type {TerrainCoverageIndex} from '../../render/terrain_coverage.ts';

const FACTOR = Math.pow(2, 13);

function addVertex(vertexArray, x, y, nx, ny, nz, t, e) {
    vertexArray.emplaceBack(
        // a_pos
        x,
        y,
        // a_normal_ed: 3-component normal and 1-component edgedistance
        Math.floor(nx * FACTOR) * 2 + t,
        ny * FACTOR * 2,
        nz * FACTOR * 2,
        // edgedistance (used for wrapping patterns around extrusion sides)
        Math.round(e)
    );
}

type CentroidAccumulator = {
    x: number;
    y: number;
    sampleCount: number;
};

/** Metres an anchor's ground may differ by and still count as where it stood. */
const ANCHOR_TOLERANCE = 0.01;

/** The first vertex of each run of consecutive vertices sharing an anchor: a feature's, as they are added together. */
export function anchorRuns(anchors: Int16Array, count: number): Uint32Array {
    const starts: number[] = [];
    for (let i = 0; i < count; i++) {
        if (i === 0 || anchors[i * 2] !== anchors[i * 2 - 2] || anchors[i * 2 + 1] !== anchors[i * 2 - 1]) starts.push(i);
    }
    return Uint32Array.from(starts);
}

export class FillExtrusionBucket implements Bucket {
    index: number;
    zoom: number;
    overscaling: number;
    layers: FillExtrusionStyleLayer[];
    layerIds: string[];
    stateDependentLayers: FillExtrusionStyleLayer[];
    stateDependentLayerIds: string[];

    layoutVertexArray: FillExtrusionLayoutArray;
    layoutVertexBuffer: VertexBuffer;

    /** Each vertex's terrain anchor (see `terrainAnchor`), kept on the main thread to work its elevation out from. */
    centroidVertexArray: PosArray;
    /** The anchors on the GPU, which nothing here reads: a custom layer drawing the bucket may tell buildings apart by them. */
    centroidVertexBuffer: VertexBuffer;
    /** Each vertex's lowest and highest ground under 3D terrain, for the DEM named by `anchorElevationKey`. */
    anchorElevationArray: StructArrayLayout2f8;
    anchorElevationBuffer: VertexBuffer;
    anchorElevationKey: string;
    /** Bumped when an anchor's elevation changes: what was drawn of the bucket's ground is then stale. */
    anchorElevationRevision = 0;
    /** The first vertex of each run of vertices sharing an anchor, and each run's lowest and highest ground. */
    private anchorRuns: Uint32Array;
    private anchorRunElevations: Float32Array;
    /** The terrain coverage the elevations were last checked against, so an unchanged one skips the check. */
    anchorElevationIndex: TerrainCoverageIndex | null;

    indexArray: TriangleIndexArray;
    indexBuffer: IndexBuffer;

    hasDependencies: boolean;
    programConfigurations: ProgramConfigurationSet<FillExtrusionStyleLayer>;
    segments: SegmentVector;
    uploaded: boolean;
    /** Bumped when feature state repaints the bucket: what the map's shading drew of it is then stale. */
    paintRevision = 0;
    features: BucketFeature[];

    constructor(options: BucketParameters<FillExtrusionStyleLayer>) {
        this.zoom = options.zoom;
        this.overscaling = options.overscaling;
        this.layers = options.layers;
        this.layerIds = this.layers.map(layer => layer.id);
        this.index = options.index;
        this.hasDependencies = false;

        this.layoutVertexArray = new FillExtrusionLayoutArray();
        this.centroidVertexArray = new PosArray();
        this.indexArray = new TriangleIndexArray();
        this.programConfigurations = new ProgramConfigurationSet(options.layers, options.zoom);
        this.segments = new SegmentVector();
        this.stateDependentLayerIds = this.layers.filter((l) => l.isStateDependent()).map((l) => l.id);
    }

    populate(features: IndexedFeature[], options: PopulateParameters, canonical: CanonicalTileID): void {
        this.features = [];
        this.hasDependencies = hasPattern('fill-extrusion', this.layers, options);

        const globalProperties = new EvaluationParameters(this.zoom);
        const layer = this.layers[0];
        const roundedCornerDistanceInMeters = layer.layout.get('fill-extrusion-rounded-corner-distance');
        const roundedCornerDistance = roundedCornerDistanceInMeters > 0 ? getTileUnitsForMeters(roundedCornerDistanceInMeters, canonical) : 0;
        const needGeometry = layer._featureFilter.needGeometry;

        for (const {feature, id, index, sourceLayerIndex} of features) {
            const evaluationFeature = toEvaluationFeature(feature, needGeometry);

            if (!layer._featureFilter.filter(globalProperties, evaluationFeature, canonical)) continue;

            const rawGeometry = needGeometry ? evaluationFeature.geometry : loadGeometry(feature);
            const geometry = roundPolygonCornersIfNeeded(rawGeometry, roundedCornerDistance);

            const bucketFeature: BucketFeature = {
                id,
                sourceLayerIndex,
                index,
                geometry,
                properties: feature.properties,
                type: feature.type,
                patterns: {}
            };

            if (this.hasDependencies) {
                this.features.push(addPatternDependencies('fill-extrusion', this.layers, bucketFeature, {zoom: this.zoom}, options));
            } else {
                this.addFeature(bucketFeature, bucketFeature.geometry, index, canonical, {}, options.subdivisionGranularity);
            }

            options.featureIndex.insert(feature, bucketFeature.geometry, index, sourceLayerIndex, this.index, true);
        }
    }

    addFeatures({options, canonical, patternPositions}: BucketDependencyParameters): void {
        for (const feature of this.features) {
            const {geometry} = feature;
            this.addFeature(feature, geometry, feature.index, canonical, patternPositions, options.subdivisionGranularity);
        }
    }

    update(states: FeatureStates, vtLayer: VectorTileLayerLike, imagePositions: {[_: string]: ImagePosition}): void {
        if (!this.stateDependentLayers.length) return;
        this.programConfigurations.updatePaintArrays(states, vtLayer, this.stateDependentLayers, {
            imagePositions
        });
        this.paintRevision++;
    }

    isEmpty(): boolean {
        return this.layoutVertexArray.length === 0 && this.centroidVertexArray.length === 0;
    }

    uploadPending(): boolean {
        return !this.uploaded || this.programConfigurations.needsUpload;
    }

    upload(context: Context): void {
        if (!this.uploaded) {
            this.layoutVertexBuffer = context.createVertexBuffer(this.layoutVertexArray, layoutAttributes);
            this.centroidVertexBuffer = context.createVertexBuffer(this.centroidVertexArray, centroidAttributes.members, true);
            this.indexBuffer = context.createIndexBuffer(this.indexArray);
        }
        this.programConfigurations.upload(context);
        this.uploaded = true;
    }

    destroy(): void {
        if (!this.layoutVertexBuffer) return;
        this.layoutVertexBuffer.destroy();
        this.indexBuffer.destroy();
        this.programConfigurations.destroy();
        this.segments.destroy();
        this.centroidVertexBuffer.destroy();
        this.anchorElevationBuffer?.destroy();
    }

    /**
     * The buffer of each vertex's ground elevation, read again only when `key`, naming the DEM it is read from,
     * changes, and written again only where an anchor's ground has moved: the same ground under another name, or a
     * change elsewhere in the tile, leaves the buffer and `anchorElevationRevision` as they were.
     */
    updateAnchorElevations(context: Context, key: string, reader: () => (x: number, y: number) => number): VertexBuffer {
        if (this.anchorElevationBuffer && this.anchorElevationKey === key) return this.anchorElevationBuffer;
        const elevationAt = reader();
        const anchors = this.centroidVertexArray.int16;
        const count = this.centroidVertexArray.length;
        const runs = this.anchorRuns ??= anchorRuns(anchors, count);
        const first = !this.anchorElevationArray;
        if (first) {
            this.anchorElevationArray = new StructArrayLayout2f8();
            this.anchorElevationArray.resize(count);
            this.anchorRunElevations = new Float32Array(runs.length * 2);
        }
        const elevations = this.anchorElevationArray.float32;
        const held = this.anchorRunElevations;
        // A layer standing at its anchor is laid level, so nothing raises its top over the ground around.
        const level = this.ground() === 'center';
        let changed = first;
        for (let r = 0; r < runs.length; r++) {
            const start = runs[r];
            const end = r + 1 < runs.length ? runs[r + 1] : count;
            let [lowest, highest] = anchorElevation(anchors[start * 2], anchors[start * 2 + 1], elevationAt);
            if (level) highest = lowest - GROUND_CLEARANCE;
            if (!first && Math.abs(lowest - held[r * 2]) < ANCHOR_TOLERANCE && Math.abs(highest - held[r * 2 + 1]) < ANCHOR_TOLERANCE) continue;
            held[r * 2] = lowest;
            held[r * 2 + 1] = highest;
            changed = true;
            for (let i = start; i < end; i++) {
                elevations[i * 2] = lowest;
                elevations[i * 2 + 1] = highest;
            }
        }
        this.anchorElevationKey = key;
        if (!changed && this.anchorElevationBuffer) return this.anchorElevationBuffer;
        this.anchorElevationRevision++;
        if (this.anchorElevationBuffer) this.anchorElevationBuffer.updateData(this.anchorElevationArray);
        else this.anchorElevationBuffer = context.createVertexBuffer(this.anchorElevationArray, anchorElevationAttributes.members, true);
        return this.anchorElevationBuffer;
    }

    private ground(): ExtrusionGround {
        return this.layers[0].layout.get('fill-extrusion-ground');
    }

    addFeature(feature: BucketFeature, geometry: Point[][], index: number, canonical: CanonicalTileID, imagePositions: {[_: string]: ImagePosition}, subdivisionGranularity: SubdivisionGranularitySetting): void {
        const ground = this.ground();
        for (const polygon of classifyRings(geometry, EARCUT_MAX_RINGS)) {
            // A polygon is drawn by the one tile that holds the centre of its bounds, on ground every tile agrees on.
            const anchor = terrainAnchor(polygon, ground);
            if (!anchor) continue;
            const centroid: CentroidAccumulator = {x: 0, y: 0, sampleCount: 0};
            const oldVertexCount = this.layoutVertexArray.length;
            this.processPolygon(centroid, canonical, feature, polygon, subdivisionGranularity);

            const addedVertices = this.layoutVertexArray.length - oldVertexCount;

            for (let i = 0; i < addedVertices; i++) {
                this.centroidVertexArray.emplaceBack(Math.floor(anchor.x), Math.floor(anchor.y));
            }
        }

        this.programConfigurations.populatePaintArrays(this.layoutVertexArray.length, feature, index, {imagePositions, canonical});
    }

    private processPolygon(
        centroid: CentroidAccumulator,
        canonical: CanonicalTileID,
        feature: BucketFeature,
        polygon: Point[][],
        subdivisionGranularity: SubdivisionGranularitySetting
    ): void {
        if (polygon.length < 1) {
            return;
        }

        if (isEntirelyOutside(polygon[0])) {
            return;
        }

        // Only consider the un-subdivided polygon outer ring for centroid calculation
        for (const ring of polygon) {
            if (ring.length === 0) {
                continue;
            }

            // Here we don't mind if a hole ring is entirely outside, unlike when generating geometry later.
            accumulatePointsToCentroid(centroid, ring);
        }

        const segmentReference = {
            segment: this.segments.prepareSegment(4, this.layoutVertexArray, this.indexArray)
        };
        const granularity = subdivisionGranularity.fill.getGranularityForZoomLevel(canonical.z);
        const isPolygon = VectorTileFeature.types[feature.type] === 'Polygon';

        for (const ring of polygon) {
            if (ring.length === 0) {
                continue;
            }

            if (isEntirelyOutside(ring)) {
                continue;
            }

            const subdividedRing = subdivideVertexLine(ring, granularity, isPolygon);
            this._generateSideFaces(subdividedRing, segmentReference);
        }

        // Only triangulate and draw the area of the feature if it is a polygon
        // Other feature types (e.g. LineString) do not have area, so triangulation is pointless / undefined
        if (!isPolygon)
            return;

        // Do not generate outlines, since outlines already got subdivided earlier.
        const subdividedPolygon = subdividePolygon(polygon, canonical, granularity, false);
        const vertexArray = this.layoutVertexArray;

        fillLargeMeshArrays(
            (x, y) => {
                addVertex(vertexArray, x, y, 0, 0, 1, 1, 0);
            },
            this.segments,
            this.layoutVertexArray,
            this.indexArray,
            subdividedPolygon.verticesFlattened,
            subdividedPolygon.indicesTriangles
        );
    }

    /**
     * Generates side faces for the supplied geometry. Assumes `geometry` to be a line string, like the output of {@link subdivideVertexLine}.
     * For rings, it is assumed that the first and last vertex of `geometry` are equal.
     */
    private _generateSideFaces(geometry: Point[], segmentReference: {segment: Segment}): void {
        let edgeDistance = 0;
        const hasRoundedCorners = this.layers[0].layout.get('fill-extrusion-rounded-corner-distance') > 0;
        const wallNormals = hasRoundedCorners ? roundedWallNormals(geometry) : null;

        for (let p = 1; p < geometry.length; p++) {
            const p1 = geometry[p];
            const p2 = geometry[p - 1];

            if (isBoundaryEdge(p1, p2) || (wallNormals && !wallNormals[p])) {
                continue;
            }

            if (segmentReference.segment.vertexLength + 4 > SegmentVector.MAX_VERTEX_ARRAY_LENGTH) {
                segmentReference.segment = this.segments.prepareSegment(4, this.layoutVertexArray, this.indexArray);
            }

            const perp = p1.sub(p2)._perp()._unit();
            const {start, end} = wallNormals ? wallNormals[p] : {start: perp, end: perp};
            const dist = p2.dist(p1);
            if (edgeDistance + dist > 32768) edgeDistance = 0;

            addVertex(this.layoutVertexArray, p1.x, p1.y, end.x, end.y, 0, 0, edgeDistance);
            addVertex(this.layoutVertexArray, p1.x, p1.y, end.x, end.y, 0, 1, edgeDistance);

            edgeDistance += dist;

            addVertex(this.layoutVertexArray, p2.x, p2.y, start.x, start.y, 0, 0, edgeDistance);
            addVertex(this.layoutVertexArray, p2.x, p2.y, start.x, start.y, 0, 1, edgeDistance);

            const bottomRight = segmentReference.segment.vertexLength;

            // ┌──────┐
            // │ 0  1 │ Counter-clockwise winding order.
            // │      │ Triangle 1: 0 => 2 => 1
            // │ 2  3 │ Triangle 2: 1 => 2 => 3
            // └──────┘
            this.indexArray.emplaceBack(bottomRight, bottomRight + 2, bottomRight + 1);
            this.indexArray.emplaceBack(bottomRight + 1, bottomRight + 2, bottomRight + 3);

            segmentReference.segment.vertexLength += 4;
            segmentReference.segment.primitiveLength += 2;
        }
    }
}

/**
 * Accumulates geometry to centroid. Geometry can be either a polygon ring, a line string or a closed line string.
 * In case of a polygon ring or line ring, the last vertex is ignored if it is the same as the first vertex.
 */
function accumulatePointsToCentroid(centroid: CentroidAccumulator, geometry: Point[]): void {
    for (let i = 0; i < geometry.length; i++) {
        const p = geometry[i];

        if (i === geometry.length - 1 && geometry[0].x === p.x && geometry[0].y === p.y) {
            continue;
        }

        centroid.x += p.x;
        centroid.y += p.y;
        centroid.sampleCount++;
    }
}

register('FillExtrusionBucket', FillExtrusionBucket, {omit: ['layers', 'features']});
