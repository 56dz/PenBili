/* 真机核对 dm_ft_abi.h 的结构体布局：dlopen libfreetype，载入「弹」，
 * 打印字形位图尺寸。数值合理（宽高 ~px、pixel_mode=2、num_grays=256）即布局正确。
 * 用法（只在 /tmp 运行）：/tmp/ft_abi_probe /etc/miniapp/resources/fonts/HarmonyOS_Sans_SC_Regular.ttf 24 */
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include "../native/csrc/video/dm_ft_abi.h"

int main(int argc, char **argv) {
    void *h = dlopen("libfreetype.so.6", RTLD_LAZY);
    int (*init)(void **), (*newf)(void *, const char *, long, void **);
    int (*setpx)(void *, unsigned, unsigned), (*loadc)(void *, unsigned long, int);
    void *lib = NULL, *face = NULL;
    dm_FT_FaceRec *f;
    dm_FT_GlyphSlotRec *g;
    int px = argc > 2 ? atoi(argv[2]) : 24;
    if (!h) { printf("dlopen fail\n"); return 1; }
    *(void **)&init = dlsym(h, "FT_Init_FreeType");
    *(void **)&newf = dlsym(h, "FT_New_Face");
    *(void **)&setpx = dlsym(h, "FT_Set_Pixel_Sizes");
    *(void **)&loadc = dlsym(h, "FT_Load_Char");
    if (init(&lib) || newf(lib, argv[1], 0, &face)) { printf("face fail\n"); return 1; }
    f = (dm_FT_FaceRec *)face;
    printf("num_glyphs=%ld upem=%u asc=%d desc=%d family=%s\n", f->num_glyphs,
           f->units_per_EM, f->ascender, f->descender, f->family_name ? f->family_name : "?");
    if (setpx(face, 0, (unsigned)px)) { printf("setpx fail\n"); return 1; }
    if (loadc(face, 0x5F39, DM_FT_LOAD_RENDER)) { printf("load fail\n"); return 1; }
    g = f->glyph;
    printf("glyph=%p face_back=%d rows=%u width=%u pitch=%d mode=%u grays=%u left=%d top=%d adv=%ld\n",
           (void *)g, g->face == face, g->bitmap.rows, g->bitmap.width, g->bitmap.pitch,
           g->bitmap.pixel_mode, g->bitmap.num_grays, g->bitmap_left, g->bitmap_top,
           g->advance.x >> 6);
    return 0;
}
