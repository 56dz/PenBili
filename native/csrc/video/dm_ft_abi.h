/*
 * FreeType 2 公开结构体的最小镜像（只到我们要读的字段为止）。
 *
 * 为什么不 #include <ft2build.h>：交叉编译环境里没有 FreeType 头文件，
 * 设备上只有 libfreetype.so.6（X7 Pro 固件里连 libcairo 都没有，
 * 见 docs/danmaku.md §9）。这几个结构体从 FreeType 2.0 起字段顺序就没变过，
 * 属于官方承诺的公开 ABI（freetype.h 里的 FT_FaceRec / FT_GlyphSlotRec / FT_Bitmap）。
 *
 * 布局正确性由 tools/ft_abi_probe.c 在真机上逐字段核对过（3.5.36）。
 */
#ifndef PB2_DM_FT_ABI_H
#define PB2_DM_FT_ABI_H

typedef long dm_FT_Pos;
typedef long dm_FT_Fixed;

typedef struct {
    void *data;
    void (*finalizer)(void *);
} dm_FT_Generic;

typedef struct {
    dm_FT_Pos x;
    dm_FT_Pos y;
} dm_FT_Vector;

typedef struct {
    unsigned int rows;
    unsigned int width;
    int pitch;
    unsigned char *buffer;
    unsigned short num_grays;
    unsigned char pixel_mode;
    unsigned char palette_mode;
    void *palette;
} dm_FT_Bitmap;

typedef struct {
    dm_FT_Pos width;
    dm_FT_Pos height;
    dm_FT_Pos horiBearingX;
    dm_FT_Pos horiBearingY;
    dm_FT_Pos horiAdvance;
    dm_FT_Pos vertBearingX;
    dm_FT_Pos vertBearingY;
    dm_FT_Pos vertAdvance;
} dm_FT_Glyph_Metrics;

typedef struct {
    void *library;
    void *face;
    void *next;
    unsigned int glyph_index;
    dm_FT_Generic generic;
    dm_FT_Glyph_Metrics metrics;
    dm_FT_Fixed linearHoriAdvance;
    dm_FT_Fixed linearVertAdvance;
    dm_FT_Vector advance;
    int format;
    dm_FT_Bitmap bitmap;
    int bitmap_left;
    int bitmap_top;
} dm_FT_GlyphSlotRec;

typedef struct {
    dm_FT_Pos xMin, yMin, xMax, yMax;
} dm_FT_BBox;

typedef struct {
    long num_faces;
    long face_index;
    long face_flags;
    long style_flags;
    long num_glyphs;
    char *family_name;
    char *style_name;
    int num_fixed_sizes;
    void *available_sizes;
    int num_charmaps;
    void *charmaps;
    dm_FT_Generic generic;
    dm_FT_BBox bbox;
    unsigned short units_per_EM;
    short ascender;
    short descender;
    short height;
    short max_advance_width;
    short max_advance_height;
    short underline_position;
    short underline_thickness;
    dm_FT_GlyphSlotRec *glyph;
} dm_FT_FaceRec;

#define DM_FT_LOAD_RENDER 4
#define DM_FT_PIXEL_MODE_GRAY 2

#endif
