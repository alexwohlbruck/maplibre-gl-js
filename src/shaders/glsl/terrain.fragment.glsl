uniform sampler2D u_texture;

in vec2 v_texture_pos;
in float v_relief;

#ifdef SHADING
in highp vec4 v_sun;
in highp vec2 v_occlusion;
#endif

uniform vec4 u_fog_color;

void main() {
    vec4 surface_color = texture(u_texture, vec2(v_texture_pos.x, 1.0 - v_texture_pos.y));
    surface_color.rgb *= v_relief;
    #ifdef SHADING
    // Laid over each drape as it would be over them all: the drapes are premultiplied.
    vec4 shade = ground_shade(v_sun, v_occlusion);
    surface_color.rgb = surface_color.rgb * (1.0 - shade.a) + shade.rgb * surface_color.a;
    #endif
    // The draped ground carries flat lines, which cannot fade on their own: the whole surface hazes into the fog instead.
    fragColor = mix(u_fog_color, surface_color, horizon_fade(1.0 / gl_FragCoord.w));
}
