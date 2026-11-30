layout(location = 0) in vec2 a_pos;
layout(location = 1) in ivec4 a_normal_ed;

#ifdef TERRAIN3D
    layout(location = 2) in vec2 a_anchor_elevation;
#endif

#pragma maplibre: define highp float base
#pragma maplibre: define highp float height
#pragma maplibre: define highp float opacity

#ifdef LIGHT
#pragma maplibre: define highp float facade_style
#pragma maplibre: define highp float facade_seed
// The building's style, its seed as the shaded walls hash it, and its height.
out highp vec3 v_lit;

float shade_hash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}
#endif

// An extrusion as the map's shading sees it from the sun, or from overhead: where it stands, and nothing else.
void main() {
    #pragma maplibre: initialize highp float base
    #pragma maplibre: initialize highp float height
    #pragma maplibre: initialize highp float opacity
    #ifdef LIGHT
    #pragma maplibre: initialize highp float facade_style
    #pragma maplibre: initialize highp float facade_seed
    v_lit = vec3(facade_style, shade_hash(vec2(mod(facade_seed, 256.0), floor(facade_seed / 256.0)) + 0.5), max(0.0, height));
    #endif

    if (height < 0.0 || opacity <= 0.0) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }

    bool top = (a_normal_ed.x & 1) > 0;
    #ifdef TERRAIN3D
        float ground = a_anchor_elevation.x;
        float elevation = (top ? max(0.0, height) : max(0.0, base)) + ground;
        if (top && base <= 0.0) elevation = max(elevation, a_anchor_elevation.y + GROUND_CLEARANCE);
    #else
        float elevation = top ? max(0.0, height) : max(0.0, base);
    #endif
    gl_Position = u_projection_matrix * vec4(a_pos, elevation, 1.0);
}
