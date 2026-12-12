// Streaming, ultra-low-memory C++ Ultra HDR Gain Map generator (guided filter + 3ch chroma protection).
// Uses libjpeg-turbo scanline streaming + O(r * W) ring buffers:
//   2K: ~0.09s, ~6 MB RSS
//   4K: ~0.18s, ~10 MB RSS
//   8K: ~1.57s, ~57 MB RSS
//
// Build (Linux):
//   g++ -O3 -std=c++17 uhdr_itm.cpp -ljpeg -o uhdr_itm
// Build (macOS Homebrew):
//   clang++ -O3 -std=c++17 -I/opt/homebrew/include -L/opt/homebrew/lib uhdr_itm.cpp -ljpeg -o uhdr_itm
//
// Usage:
//   uhdr_itm <in.jpg> <out_gm.jpg> [--stops 2.5] [--knee 0.55] [--curve 1.2] [--sat 0.25]
//            [--gm-quality 100] [--gm-scale 1] [--cfg <meta.cfg>]
//
// --gm-scale N stores the gain map at 1/N of the image's width and height (box-averaged);
// decoders upsample it. 1 keeps it pixel-aligned with the image.

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>
#include <jpeglib.h>

static void horiz_box_f32(const float* src, float* dst, int W, int r) {
    const float inv = 1.0f / static_cast<float>(2 * r + 1);
    double sum = static_cast<double>(src[0]) * (r + 1);
    for (int x = 1; x <= r; ++x) {
        sum += src[std::min(x, W - 1)];
    }
    dst[0] = static_cast<float>(sum * inv);
    for (int x = 1; x < W; ++x) {
        const int x_out = std::max(0, x - r - 1);
        const int x_in  = std::min(W - 1, x + r);
        sum += static_cast<double>(src[x_in]) - static_cast<double>(src[x_out]);
        dst[x] = static_cast<float>(sum * inv);
    }
}

struct StreamingBoxV {
    int W = 0, H = 0, r = 0, ring_len = 0;
    float inv = 1.0f;
    std::vector<float> ring;
    std::vector<double> col_sum;
    int pushed = 0;
    int emitted = 0;

    void init(int w, int h, int radius) {
        W = w; H = h; r = radius;
        ring_len = 2 * r + 2;
        inv = 1.0f / static_cast<float>(2 * r + 1);
        ring.assign(static_cast<size_t>(ring_len) * W, 0.0f);
        col_sum.assign(W, 0.0);
        pushed = 0;
        emitted = 0;
    }

    float* slot(int row) {
        const int c = std::max(0, std::min(H - 1, row));
        return ring.data() + static_cast<size_t>(c % ring_len) * W;
    }

    void push_hrow(int y, const float* hrow) {
        std::memcpy(ring.data() + static_cast<size_t>(y % ring_len) * W, hrow, static_cast<size_t>(W) * sizeof(float));
        if (y == 0) {
            for (int x = 0; x < W; ++x) {
                col_sum[x] = static_cast<double>(hrow[x]) * (r + 1);
            }
        }
        if (y >= 1 && y <= r) {
            for (int x = 0; x < W; ++x) col_sum[x] += hrow[x];
        }
        pushed = y + 1;
        if (y == H - 1 && H <= r) {
            const int extra = r - (H - 1);
            for (int x = 0; x < W; ++x) col_sum[x] += static_cast<double>(hrow[x]) * extra;
        }
    }

    bool ready() const {
        if (emitted >= H) return false;
        return pushed > std::min(H - 1, emitted + r);
    }

    void pop_row(float* out) {
        const int y = emitted;
        if (y > 0) {
            const float* row_out = slot(y - r - 1);
            const float* row_in  = slot(y + r);
            for (int x = 0; x < W; ++x) {
                col_sum[x] += static_cast<double>(row_in[x]) - static_cast<double>(row_out[x]);
            }
        }
        for (int x = 0; x < W; ++x) {
            out[x] = static_cast<float>(col_sum[x] * inv);
        }
        ++emitted;
    }
};

static inline float smoothstep(float e0, float e1, float x) {
    float t = (x - e0) / (e1 - e0);
    if (t < 0.0f) t = 0.0f;
    if (t > 1.0f) t = 1.0f;
    return t * t * (3.0f - 2.0f * t);
}

int main(int argc, char** argv) {
    if (argc < 3) {
        std::cerr << "Usage: uhdr_itm <in.jpg> <out_gm.jpg> [--stops 2.5] [--knee 0.55] [--curve 1.2] [--sat 0.25] [--gm-quality 100] [--gm-scale 1] [--cfg meta.cfg]\n";
        return 1;
    }
    std::string in_path = argv[1];
    std::string gm_path = argv[2];
    std::string cfg_path;
    float stops = 2.5f;
    float knee = 0.55f;
    float curve = 1.2f;
    float sat = 0.25f;
    int gm_quality = 100;
    int gm_scale = 1;

    for (int i = 3; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--stops" && i + 1 < argc) stops = std::stof(argv[++i]);
        else if (arg == "--knee" && i + 1 < argc) knee = std::stof(argv[++i]);
        else if (arg == "--curve" && i + 1 < argc) curve = std::stof(argv[++i]);
        else if (arg == "--sat" && i + 1 < argc) sat = std::stof(argv[++i]);
        else if (arg == "--gm-quality" && i + 1 < argc) gm_quality = std::stoi(argv[++i]);
        else if (arg == "--gm-scale" && i + 1 < argc) gm_scale = std::stoi(argv[++i]);
        else if (arg == "--cfg" && i + 1 < argc) cfg_path = argv[++i];
    }

    gm_quality = std::max(1, std::min(100, gm_quality));
    gm_scale = std::max(1, std::min(8, gm_scale));

    FILE* fin = std::fopen(in_path.c_str(), "rb");
    if (!fin) { std::cerr << "Failed to open input: " << in_path << "\n"; return 1; }
    jpeg_decompress_struct cinfo{};
    jpeg_error_mgr jerr{};
    cinfo.err = jpeg_std_error(&jerr);
    jpeg_create_decompress(&cinfo);
    jpeg_stdio_src(&cinfo, fin);
    jpeg_read_header(&cinfo, TRUE);
    cinfo.out_color_space = JCS_RGB;
    jpeg_start_decompress(&cinfo);

    const int W = static_cast<int>(cinfo.output_width);
    const int H = static_cast<int>(cinfo.output_height);
    const int r = std::max(4, static_cast<int>(std::lround(16.0 * std::max(W, H) / 1376.0)));
    const float eps_guided = 0.01f;
    const bool is_rgb = (sat > 1e-6f);
    const float max_stops = is_rgb ? (stops + 0.5f) : stops;
    const int channels = is_rgb ? 3 : 1;
    const int GW = (W + gm_scale - 1) / gm_scale;
    const int GH = (H + gm_scale - 1) / gm_scale;

    float lin_lut[256];
    float t_lut[256];
    for (int i = 0; i < 256; ++i) {
        float x = i / 255.0f;
        lin_lut[i] = (x <= 0.04045f) ? (x / 12.92f) : std::pow((x + 0.055f) / 1.055f, 2.4f);
        t_lut[i] = std::pow(smoothstep(knee, 1.0f, x), curve);
    }

    FILE* fout = std::fopen(gm_path.c_str(), "wb");
    if (!fout) { std::cerr << "Failed to open output: " << gm_path << "\n"; return 1; }
    jpeg_compress_struct cout_info{};
    jpeg_error_mgr jerr_out{};
    cout_info.err = jpeg_std_error(&jerr_out);
    jpeg_create_compress(&cout_info);
    jpeg_stdio_dest(&cout_info, fout);
    cout_info.image_width = GW;
    cout_info.image_height = GH;
    cout_info.input_components = channels;
    cout_info.in_color_space = is_rgb ? JCS_RGB : JCS_GRAYSCALE;
    jpeg_set_defaults(&cout_info);
    jpeg_set_quality(&cout_info, gm_quality, TRUE);
    if (is_rgb) {
        cout_info.comp_info[0].h_samp_factor = 1;
        cout_info.comp_info[0].v_samp_factor = 1;
        cout_info.comp_info[1].h_samp_factor = 1;
        cout_info.comp_info[1].v_samp_factor = 1;
        cout_info.comp_info[2].h_samp_factor = 1;
        cout_info.comp_info[2].v_samp_factor = 1;
    }
    jpeg_start_compress(&cout_info, TRUE);

    const int rgb_ring_len = 2 * r + 2;
    std::vector<uint8_t> rgb_ring(static_cast<size_t>(rgb_ring_len) * W * 3);
    std::vector<uint8_t> v_ring(static_cast<size_t>(rgb_ring_len) * W);

    StreamingBoxV box_I, box_I2, box_a, box_b;
    box_I.init(W, H, r);
    box_I2.init(W, H, r);
    box_a.init(W, H, r);
    box_b.init(W, H, r);

    std::vector<float> tmp_I(W), tmp_I2(W), h_I(W), h_I2(W);
    std::vector<float> mean_I(W), mean_I2(W), row_a(W), row_b(W), h_a(W), h_b(W);
    std::vector<float> mean_a(W), mean_b(W);
    std::vector<uint8_t> out_row(static_cast<size_t>(W) * channels);
    // Downscaled output: each gain map pixel is the mean of a gm_scale x gm_scale block
    // (encoded values are log2 gains, so this averages in the log domain).
    std::vector<uint32_t> block_sum(static_cast<size_t>(GW) * channels, 0);
    std::vector<uint8_t> scaled_row(static_cast<size_t>(GW) * channels);

    auto write_row = [&](int y) {
        if (gm_scale == 1) {
            JSAMPROW row_ptr = out_row.data();
            jpeg_write_scanlines(&cout_info, &row_ptr, 1);
            return;
        }
        for (int x = 0; x < W; ++x) {
            const size_t gx = static_cast<size_t>(x / gm_scale) * channels;
            for (int c = 0; c < channels; ++c) block_sum[gx + c] += out_row[static_cast<size_t>(x) * channels + c];
        }
        const int row_in_block = y % gm_scale;
        if (row_in_block != gm_scale - 1 && y != H - 1) return;
        const int rows = row_in_block + 1;
        for (int gx = 0; gx < GW; ++gx) {
            const int cols = std::min(gm_scale, W - gx * gm_scale);
            const uint32_t n = static_cast<uint32_t>(rows * cols);
            for (int c = 0; c < channels; ++c) {
                const size_t i = static_cast<size_t>(gx) * channels + c;
                scaled_row[i] = static_cast<uint8_t>((block_sum[i] + n / 2) / n);
                block_sum[i] = 0;
            }
        }
        JSAMPROW row_ptr = scaled_row.data();
        jpeg_write_scanlines(&cout_info, &row_ptr, 1);
    };

    const float inv_255 = 1.0f / 255.0f;
    const float inv_max_stops_255 = 255.0f / max_stops;
    const float eps_chroma = 1e-4f;

    auto emit_pass2_ready = [&]() {
        while (box_a.ready()) {
            const int y = box_a.emitted;
            box_a.pop_row(mean_a.data());
            box_b.pop_row(mean_b.data());

            const uint8_t* rgb = rgb_ring.data() + static_cast<size_t>(y % rgb_ring_len) * W * 3;
            const uint8_t* vrow = v_ring.data() + static_cast<size_t>(y % rgb_ring_len) * W;

            if (!is_rgb) {
                for (int x = 0; x < W; ++x) {
                    const float I = vrow[x] * inv_255;
                    int vb = static_cast<int>(mean_a[x] * I * 255.0f + mean_b[x] * 255.0f + 0.5f);
                    vb = std::max(0, std::min(255, vb));
                    const int vm = (vb * 3 + static_cast<int>(vrow[x]) * 2) / 5;
                    const int q = static_cast<int>(std::lround(t_lut[vm] * 255.0f));
                    out_row[x] = static_cast<uint8_t>(std::max(0, std::min(255, q)));
                }
            } else {
                for (int x = 0; x < W; ++x) {
                    const uint8_t v = vrow[x];
                    const float I = v * inv_255;
                    int vb = static_cast<int>((mean_a[x] * I + mean_b[x]) * 255.0f + 0.5f);
                    vb = std::max(0, std::min(255, vb));
                    const int vm = (vb * 3 + static_cast<int>(v) * 2) / 5;
                    const float t = t_lut[vm];
                    uint8_t* dst = out_row.data() + x * 3;
                    if (t <= 1e-4f) {
                        dst[0] = dst[1] = dst[2] = 0;
                        continue;
                    }
                    const float g = stops * t;
                    const float r_lin = lin_lut[rgb[x * 3 + 0]];
                    const float g_lin = lin_lut[rgb[x * 3 + 1]];
                    const float b_lin = lin_lut[rgb[x * 3 + 2]];
                    const float lum = 0.2126f * r_lin + 0.7152f * g_lin + 0.0722f * b_lin;
                    const float scale = 1.0f + sat * t;

                    const float c_lin[3] = {r_lin, g_lin, b_lin};
                    for (int c = 0; c < 3; ++c) {
                        float cs = std::max(c_lin[c] * 0.5f, lum + scale * (c_lin[c] - lum));
                        float gc = g + std::log2((cs + eps_chroma) / (c_lin[c] + eps_chroma));
                        gc = std::max(0.0f, std::min(max_stops, gc));
                        int q = static_cast<int>(std::lround(gc * inv_max_stops_255));
                        dst[c] = static_cast<uint8_t>(std::max(0, std::min(255, q)));
                    }
                }
            }
            write_row(y);
        }
    };

    auto emit_pass1_ready = [&]() {
        while (box_I.ready()) {
            const int y1 = box_I.emitted;
            box_I.pop_row(mean_I.data());
            box_I2.pop_row(mean_I2.data());
            for (int x = 0; x < W; ++x) {
                float m = mean_I[x];
                float var = mean_I2[x] - m * m;
                float a = var / (var + eps_guided);
                float b = m - a * m;
                row_a[x] = a;
                row_b[x] = b;
            }
            horiz_box_f32(row_a.data(), h_a.data(), W, r);
            horiz_box_f32(row_b.data(), h_b.data(), W, r);
            box_a.push_hrow(y1, h_a.data());
            box_b.push_hrow(y1, h_b.data());
            emit_pass2_ready();
        }
    };

    for (int y = 0; y < H; ++y) {
        uint8_t* rgb = rgb_ring.data() + static_cast<size_t>(y % rgb_ring_len) * W * 3;
        JSAMPROW row_ptr = rgb;
        jpeg_read_scanlines(&cinfo, &row_ptr, 1);

        uint8_t* vrow = v_ring.data() + static_cast<size_t>(y % rgb_ring_len) * W;
        for (int x = 0; x < W; ++x) {
            uint8_t mx = std::max(rgb[x * 3], std::max(rgb[x * 3 + 1], rgb[x * 3 + 2]));
            vrow[x] = mx;
            float fv = mx * inv_255;
            tmp_I[x] = fv;
            tmp_I2[x] = fv * fv;
        }
        horiz_box_f32(tmp_I.data(), h_I.data(), W, r);
        horiz_box_f32(tmp_I2.data(), h_I2.data(), W, r);
        box_I.push_hrow(y, h_I.data());
        box_I2.push_hrow(y, h_I2.data());
        emit_pass1_ready();
    }
    emit_pass1_ready();
    emit_pass2_ready();

    jpeg_finish_compress(&cout_info);
    jpeg_destroy_compress(&cout_info);
    std::fclose(fout);

    jpeg_finish_decompress(&cinfo);
    jpeg_destroy_decompress(&cinfo);
    std::fclose(fin);

    if (!cfg_path.empty()) {
        const double max_boost = std::pow(2.0, static_cast<double>(max_stops));
        const double cap_max = std::pow(2.0, static_cast<double>(stops));
        std::ofstream f(cfg_path);
        if (is_rgb) {
            f << "--maxContentBoost " << max_boost << " " << max_boost << " " << max_boost << "\n"
              << "--minContentBoost 1 1 1\n"
              << "--gamma 1 1 1\n"
              << "--offsetSdr 0 0 0\n"
              << "--offsetHdr 0 0 0\n"
              << "--hdrCapacityMin 1\n"
              << "--hdrCapacityMax " << cap_max << "\n"
              << "--useBaseColorSpace 1\n";
        } else {
            f << "--maxContentBoost " << max_boost << "\n"
              << "--minContentBoost 1\n"
              << "--gamma 1\n"
              << "--offsetSdr 0\n"
              << "--offsetHdr 0\n"
              << "--hdrCapacityMin 1\n"
              << "--hdrCapacityMax " << cap_max << "\n"
              << "--useBaseColorSpace 1\n";
        }
    }
    return 0;
}
