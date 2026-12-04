#+build js
// The browser build (js_wasm32): everything that draws, animates and
// synthesizes works; what needs files or ffmpeg (footage, decoding and
// analysing audio, voice-over timelines) is stubbed here.
package fx

import "base:runtime"
import "core:mem"
import "core:strings"
import sk "../sk"

// There is no virtual memory to reserve in a browser: the frame's scratch
// memory is a growing arena on the heap.
@(private = "file")
frame_arena: mem.Dynamic_Arena
@(private = "file")
frame_arena_ready: bool

@(private)
scratch_begin :: proc() -> runtime.Allocator {
	if !frame_arena_ready {
		mem.dynamic_arena_init(&frame_arena, block_size = 1 << 20)
		frame_arena_ready = true
	}
	return mem.dynamic_arena_allocator(&frame_arena)
}
@(private)
scratch_end :: proc() {mem.dynamic_arena_reset(&frame_arena)}

// Path relative to the project directory, unless absolute.
resolve :: proc(path: string) -> string {
	if strings.has_prefix(path, "/") || PROJECT_DIR == "" do return path
	return join({PROJECT_DIR, path})
}

// Joins path elements (temp allocator unless given one).
join :: proc(parts: []string, allocator := context.temp_allocator) -> string {
	return strings.join(parts, "/", allocator)
}

load_vo :: proc(path: string, allocator := context.allocator) -> (v: Vo, ok: bool) {
	return
}

release_media :: proc() {}

// A footage frame as an image: there is none in the browser.
frame :: proc(path: string, src: f32) -> ^sk.Image {return nil}

// Footage needs ffmpeg: in the browser it draws nothing.
footage :: proc(path: string, src: f32, r: Rect, fit := Image_Fit.Cover, alpha: f32 = 1, focus := Vec2{0.5, 0.5}, zoom: f32 = 1) {}
