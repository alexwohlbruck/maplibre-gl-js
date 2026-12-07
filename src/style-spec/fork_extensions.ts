/**
 * Fork extensions to the MapLibre style specification.
 *
 * These are properties this fork adds ahead of upstream adoption. The spec
 * reference object (`v8` === `latest`) is a module singleton shared by style
 * validation, expression parsing, and the style-code generator — mutating it
 * here, once, at import time makes the new properties first-class citizens
 * everywhere without patching node_modules.
 *
 * This file IS the spec diff for the upstream proposal to
 * maplibre/maplibre-style-spec: each entry below maps 1:1 onto an addition
 * to reference/v8.json there.
 */
import {v8} from '@maplibre/maplibre-gl-style-spec';

const layoutSymbol = (v8 as any).layout_symbol;
const terrain = (v8 as any).terrain;

// Relief lit by the style's `light`, the one fill extrusions are lit by, so slopes turned to it brighten and slopes
// turned away darken as the extrusions' walls do.
terrain['shading'] ||= {
    'type': 'number',
    'default': 0,
    'minimum': 0,
    'maximum': 4,
    'doc': 'How strongly the style\'s light shades the terrain\'s slopes: 0 leaves it unshaded, 1 shades it as the light lights fill extrusions, and more exaggerates the relief.'
};
const layoutLine = (v8 as any).layout_line;
const paintLine = (v8 as any).paint_line;

// Mapbox GL's property of the same name and semantics.
paintLine['line-occlusion-opacity'] ||= {
    'type': 'number',
    'default': 0,
    'minimum': 0,
    'maximum': 1,
    'transition': true,
    'doc': 'Opacity multiplier (multiplies `line-opacity`) of the parts of the line hidden behind 3D features nearer the camera: fill extrusions, 3D custom layers and the terrain. 0 hides them, 1 draws them as the rest of the line.',
    'expression': {
        'interpolated': true,
        'parameters': ['zoom']
    },
    'property-type': 'data-constant'
};

// The line counterpart of `fill-extrusion-rounded-corner-distance`: polygon
// outlines are rounded with the same code and in the same units, so an
// outline drawn over a rounded extrusion follows its corners exactly.
layoutLine['line-rounded-corner-distance'] ||= {
    'type': 'number',
    'default': 0,
    'minimum': 0,
    'units': 'meters',
    'doc': 'Rounds the corners of polygon outlines by this distance, matching `fill-extrusion-rounded-corner-distance`. Has no effect on line geometry.',
    'expression': {
        'interpolated': false,
        'parameters': []
    },
    'property-type': 'data-constant'
};

if (!layoutLine['line-elevation-profile']) {
    // Heights along a line for drawing it off the ground over terrain: bridges
    // raised to their decks, tunnels sunk to their bores. Carried as a feature
    // property so a tile can state them per line; the points are geographic, so
    // they survive clipping, simplification and re-tiling of the geometry.
    layoutLine['line-elevation-profile'] = {
        'type': 'string',
        'default': '',
        'doc': 'Heights along the line, as runs separated by `;`. Each run is a comma-separated list of integer triples: the first is longitude and latitude in 1e-7 degrees and height in decimetres, each later one the change in longitude and latitude from the point before and its own height. Heights are above sea level in the terrain\'s datum, or above the terrain under the point for a run prefixed with `~`. Points lie on the line in its direction; within a run the height is interpolated between its points, and outside the runs the line lies on the terrain. A layer with a profile is drawn in 3D rather than draped over terrain, and only while terrain is enabled.',
        'expression': {
            'interpolated': false,
            'parameters': ['zoom', 'feature']
        },
        'property-type': 'data-driven'
    };
    paintLine['line-pitch-alignment'] = {
        'type': 'enum',
        'values': {
            'map': {'doc': 'The line lies in the plane of the map, so it narrows as the map tilts away.'},
            'viewport': {'doc': 'The line keeps its width and offset in pixels however the map is tilted.'}
        },
        'default': 'map',
        'doc': 'How a line drawn with `line-elevation-profile` is widened under a tilted camera.',
        'requires': ['line-elevation-profile'],
        'expression': {
            'interpolated': false,
            'parameters': ['zoom']
        },
        'property-type': 'data-constant'
    };
    paintLine['line-depth-occlusion-factor'] = {
        'type': 'number',
        'default': 1,
        'minimum': 0,
        'maximum': 1,
        'doc': 'Whether a line drawn with `line-elevation-profile` is hidden behind 3D features nearer the camera: 0 draws it over them, any larger value hides it. Underground stretches are never hidden by the terrain over them.',
        'requires': ['line-elevation-profile'],
        'expression': {
            'interpolated': false,
            'parameters': ['zoom']
        },
        'property-type': 'data-constant'
    };
}

// A line label's height wherever it is placed along the line, so a road's name repeated along a bridge stands on
// the deck at each of its places.
layoutSymbol['symbol-elevation-profile'] ||= {
    'type': 'string',
    'default': '',
    'doc': 'Heights along the feature, in the format of `line-elevation-profile`. Each symbol placed within reach of a run takes the run\'s height under its anchor, measured from sea level or, for a `~` run, from the terrain, in place of `symbol-height-offset` and `symbol-height-anchor`. A symbol off every run keeps those.',
    'expression': {
        'interpolated': false,
        'parameters': ['zoom', 'feature']
    },
    'property-type': 'data-driven'
};

if (layoutSymbol['symbol-height-anchor']?.['property-type'] === 'data-constant') {
    // Per feature, so a layer can hold symbols over the terrain and symbols at heights of their own: a station on
    // a viaduct at the height its line is drawn at, beside one standing on the street.
    layoutSymbol['symbol-height-anchor'] = {
        ...layoutSymbol['symbol-height-anchor'],
        'expression': {'interpolated': false, 'parameters': ['zoom', 'feature']},
        'property-type': 'data-driven'
    };
}

if (!layoutSymbol['symbol-anchor-offset']) {
    // A pixel offset applied to the symbol's ANCHOR — not the image frame.
    // Unlike `icon-offset`/`text-offset` it is unaffected by `icon-rotate`,
    // and with `symbol-anchor-offset-alignment: map` the vector lives in
    // map-aligned space (+x east, +y south) and rotates with the camera
    // while the glyphs keep their own rotation alignment (upright icons
    // whose POSITION tracks the map). Use cases: symbols pinned to a
    // geographic side of a line (transit bullets riding an offset ribbon,
    // roadside labels), wind barbs / flow glyphs, cluster fans around a
    // shared anchor.
    layoutSymbol['symbol-anchor-offset'] = {
        'type': 'array',
        'value': 'number',
        'length': 2,
        'default': [0, 0],
        'units': 'pixels',
        'doc': 'Offset distance of the symbol anchor from its geometry, in pixels. The offset shifts icon and text together and is not affected by `icon-rotate` or scaled by `icon-size`. Interpretation of the vector depends on `symbol-anchor-offset-alignment`.',
        'expression': {
            'interpolated': true,
            'parameters': ['zoom', 'feature']
        },
        'property-type': 'data-driven'
    };
    layoutSymbol['symbol-anchor-offset-alignment'] = {
        'type': 'enum',
        'values': {
            'map': {
                'doc': 'The offset vector is aligned to the map: positive x points east, positive y points south. On screen the vector rotates with the camera bearing (and follows the local surface under pitch), while the symbol itself keeps its own rotation alignment.'
            },
            'viewport': {
                'doc': 'The offset vector is aligned to the viewport: positive x points right, positive y points down, regardless of camera bearing.'
            }
        },
        'default': 'viewport',
        'doc': 'Controls the frame of reference of `symbol-anchor-offset`.',
        'requires': ['symbol-anchor-offset'],
        'expression': {
            'interpolated': false,
            'parameters': ['zoom']
        },
        'property-type': 'data-constant'
    };
}

const paintFillExtrusion = (v8 as any)['paint_fill-extrusion'];

if (!paintFillExtrusion['fill-extrusion-cast-shadows']) {
    // The extrusion's part in the map's shading (`Map.setShading`): a layer that casts is drawn into the sun's
    // shadow map and the ground occlusion, and is itself lit by them.
    paintFillExtrusion['fill-extrusion-cast-shadows'] = {
        'type': 'boolean',
        'default': false,
        'doc': 'Whether the layer takes part in the map\'s shading: its extrusions cast shadows and ground occlusion, and are shaded by them. Has no effect until shading is enabled on the map.',
        'expression': {
            'interpolated': false,
            'parameters': ['zoom']
        },
        'property-type': 'data-constant'
    };
    paintFillExtrusion['fill-extrusion-roof-color'] = {
        'type': 'color',
        'default': 'rgba(0, 0, 0, 0)',
        'transition': true,
        'requires': ['fill-extrusion-cast-shadows'],
        'doc': 'The colour of an extrusion\'s top face under the map\'s shading. A fully transparent colour, the default, leaves the top the colour of the walls.',
        'expression': {
            'interpolated': true,
            'parameters': ['zoom', 'feature', 'feature-state']
        },
        'property-type': 'data-driven'
    };
    for (const [name, doc] of [
        ['fill-extrusion-facade-style', 'A number handed to the shading\'s wall shader for each extrusion, to choose how its walls are drawn.'],
        ['fill-extrusion-facade-seed', 'A whole number from 0 to 65535 handed to the shading\'s wall shader for each extrusion, hashed to vary one building from the next. A value taken from the feature, not its geometry, is the same in every zoom\'s tiles.'],
    ]) {
        paintFillExtrusion[name] = {
            'type': 'number',
            'default': 0,
            'requires': ['fill-extrusion-cast-shadows'],
            doc,
            'expression': {
                'interpolated': false,
                'parameters': ['zoom', 'feature', 'feature-state']
            },
            'property-type': 'data-driven'
        };
    }
}

const layoutFillExtrusion = (v8 as any)['layout_fill-extrusion'];

layoutFillExtrusion['fill-extrusion-ground'] ||= {
    'type': 'enum',
    'values': {
        'footprint': {
            'doc': 'Each extrusion stands on the lowest ground under its footprint, and a grounded top clears the highest ground under it, so a building on a slope neither floats nor sinks into the hill.'
        },
        'center': {
            'doc': 'Each extrusion stands on the ground at one point in the middle of its footprint, which every tile holding a piece of it agrees on. For shapes laid on ground that is level under them, such as floor plans, whose bounds reach past that level ground.'
        }
    },
    'default': 'footprint',
    'doc': 'Where under 3D terrain an extrusion reads the ground it stands on. Has no effect without terrain.',
    'expression': {
        'interpolated': false,
        'parameters': ['zoom']
    },
    'property-type': 'data-constant'
};

export {};
