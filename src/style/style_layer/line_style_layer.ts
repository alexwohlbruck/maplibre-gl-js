import {type QueryIntersectsFeatureParams, StyleLayer} from '../style_layer.ts';
import {LineBucket} from '../../data/bucket/line_bucket.ts';
import {polygonIntersectsBufferedMultiLine} from '../../util/intersection_tests.ts';
import {getMaximumPaintValue, translateDistance, translate, offsetLine} from '../query_utils.ts';
import properties, {type LineLayoutPropsPossiblyEvaluated, type LinePaintPropsPossiblyEvaluated} from './line_style_layer_properties.g.ts';
import {EvaluationParameters} from '../evaluation_parameters.ts';
import {type Transitionable, type Transitioning, type Layout, type PossiblyEvaluated, DataDrivenProperty, type PossiblyEvaluatedPropertyValue, type PropertyValue} from '../properties.ts';
import {isZoomExpression, Step, type Feature, type FeatureState, type StylePropertyExpression} from '@maplibre/maplibre-gl-style-spec';

import type {LayerSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {Bucket, BucketParameters} from '../../data/bucket.ts';
import type {LineLayoutProps, LinePaintProps} from './line_style_layer_properties.g.ts';

export class LineFloorwidthProperty extends DataDrivenProperty<number> {
    useIntegerZoom: true;

    possiblyEvaluate(value: any, parameters: EvaluationParameters): PossiblyEvaluatedPropertyValue<number> {
        parameters = new EvaluationParameters(Math.floor(parameters.zoom), {
            now: parameters.now,
            fadeDuration: parameters.fadeDuration,
            zoomHistory: parameters.zoomHistory,
            transition: parameters.transition
        });
        return super.possiblyEvaluate(value, parameters);
    }

    evaluate(value: any, globals: EvaluationParameters, feature: Feature, featureState: FeatureState): number {
        globals = new EvaluationParameters(Math.floor(globals.zoom), globals);
        return super.evaluate(value, globals, feature, featureState);
    }
}

let lineFloorwidthProperty: LineFloorwidthProperty;

export const isLineStyleLayer = (layer: StyleLayer): layer is LineStyleLayer => layer.type === 'line';

export class LineStyleLayer extends StyleLayer {
    _unevaluatedLayout: Layout<LineLayoutProps>;
    layout: PossiblyEvaluated<LineLayoutProps, LineLayoutPropsPossiblyEvaluated>;

    gradientVersion: number;
    stepInterpolant: boolean;

    _transitionablePaint: Transitionable<LinePaintProps>;
    _transitioningPaint: Transitioning<LinePaintProps>;
    paint: PossiblyEvaluated<LinePaintProps, LinePaintPropsPossiblyEvaluated>;

    constructor(layer: LayerSpecification, globalState: Record<string, any>) {
        super(layer, properties, globalState);
        this.gradientVersion = 0;
        if (!lineFloorwidthProperty) {
            lineFloorwidthProperty =
                new LineFloorwidthProperty(properties.paint.properties['line-width'].specification, 'line-floorwidth');
            lineFloorwidthProperty.useIntegerZoom = true;
        }
    }

    _handleSpecialPaintPropertyUpdate(name: string): void {
        if (name === 'line-gradient') {
            const expression = this.gradientExpression();
            if (isZoomExpression(expression)) {
                this.stepInterpolant = expression._styleExpression.expression instanceof Step;
            } else {
                this.stepInterpolant = false;
            }
            this.gradientVersion = (this.gradientVersion + 1) % Number.MAX_SAFE_INTEGER;
        }
    }

    gradientExpression(): StylePropertyExpression {
        return this._transitionablePaint._values['line-gradient'].value.expression;
    }

    offsetExpression(): StylePropertyExpression {
        return this._transitionablePaint._values['line-offset'].value.expression;
    }

    /**
     * True when `line-offset` is driven by a `["line-progress"]` expression, i.e. the offset
     * varies per-vertex along the line. Such an expression is treated as a global-property
     * constant by the possibly-evaluated pipeline (like `zoom`), so it must be detected by
     * inspecting the underlying expression AST rather than checking `paint.get(...).kind`.
     */
    hasVariableOffset(): boolean {
        return expressionReferencesLineProgress(this.offsetExpression());
    }

    /** True when a `line-elevation-profile` lifts the line off the terrain, so it is drawn in 3D rather than draped. */
    isElevated(): boolean {
        const profile = this.layout.get('line-elevation-profile');
        return !profile.isConstant() || !!profile.constantOr('');
    }

    /** The opacity the parts of the line hidden behind 3D features are drawn at; 0 when they are not drawn. */
    occlusionOpacity(): number {
        if (this.isElevated() && this.paint.get('line-depth-occlusion-factor') === 0) return 0;
        return this.paint.get('line-occlusion-opacity');
    }

    /** Rebuilds the tiles when the hidden parts start or stop being drawn, since the bucket is then cut finer. */
    override _paintPropertyRequiresRelayout<T, R>(name: string, oldValue: PropertyValue<T, R>, newValue: PropertyValue<T, R>): boolean {
        const drawn = (value: PropertyValue<T, R>) => value.value !== undefined && value.value !== 0;
        return name === 'line-occlusion-opacity' && drawn(oldValue) !== drawn(newValue);
    }

    recalculate(parameters: EvaluationParameters, availableImages: string[]): void {
        super.recalculate(parameters, availableImages);
        (this.paint._values as any)['line-floorwidth'] =
            lineFloorwidthProperty.possiblyEvaluate(this._transitioningPaint._values['line-width'].value, parameters);
    }

    createBucket(parameters: BucketParameters<any>): LineBucket {
        return new LineBucket(parameters);
    }

    queryRadius(bucket: Bucket): number {
        const lineBucket: LineBucket = (bucket as any);
        const width = getLineWidth(
            getMaximumPaintValue('line-width', this, lineBucket),
            getMaximumPaintValue('line-gap-width', this, lineBucket));
        const offset = getMaximumPaintValue('line-offset', this, lineBucket);
        return width / 2 + Math.abs(offset) + translateDistance(this.paint.get('line-translate'));
    }

    queryIntersectsFeature({
        queryGeometry,
        feature,
        featureState,
        geometry,
        projectedCamera,
        pixelsToTileUnits}: QueryIntersectsFeatureParams
    ): boolean {
        const translatedPolygon = translate(queryGeometry,
            this.paint.get('line-translate'),
            this.paint.get('line-translate-anchor'),
            -projectedCamera.bearingInRadians, pixelsToTileUnits);
        const halfWidth = pixelsToTileUnits / 2 * getLineWidth(
            this.paint.get('line-width').evaluate(feature, featureState),
            this.paint.get('line-gap-width').evaluate(feature, featureState));
        const lineOffset = this.paint.get('line-offset').evaluate(feature, featureState);
        if (lineOffset) {
            geometry = offsetLine(geometry, lineOffset * pixelsToTileUnits);
        }

        return polygonIntersectsBufferedMultiLine(translatedPolygon, geometry, halfWidth);
    }

    isTileClipped(): boolean {
        return true;
    }
}

/**
 * Walk a style property expression AST and report whether it references the `line-progress`
 * expression anywhere. Mirrors how the style-spec classifies `line-progress` in
 * `isGlobalPropertyConstant`, but that helper is not exported, so we inspect the AST directly.
 */
function expressionReferencesLineProgress(styleExpression: any): boolean {
    if (!styleExpression) return false;
    // Unwrap ZoomConstantExpression / ZoomDependentExpression -> StyleExpression -> AST root.
    const root = styleExpression._styleExpression?.expression;
    if (!root) return false;

    let found = false;
    const walk = (node: any) => {
        if (found || !node) return;
        // Compound expressions carry their operator in `name`; `line-progress` is one of them.
        if (node.name === 'line-progress') {
            found = true;
            return;
        }
        if (typeof node.eachChild === 'function') {
            node.eachChild(walk);
        }
    };
    walk(root);
    return found;
}

function getLineWidth(lineWidth: number, lineGapWidth: number): number {
    if (lineGapWidth > 0) {
        return lineGapWidth + 2 * lineWidth;
    } else {
        return lineWidth;
    }
}
