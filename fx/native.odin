#+build !js
// What the native build does differently from the browser one (web.odin).
package fx

import "base:runtime"
import "core:mem/virtual"
import "core:path/filepath"

@(private = "file", thread_local)
frame_arena: virtual.Arena

// The frame's scratch allocator; scratch_end frees all of it.
@(private)
scratch_begin :: proc() -> runtime.Allocator {return virtual.arena_allocator(&frame_arena)}
@(private)
scratch_end :: proc() {virtual.arena_free_all(&frame_arena)}

// Path relative to the project directory, unless absolute.
resolve :: proc(path: string) -> string {
	if filepath.is_abs(path) || PROJECT_DIR == "" do return path
	return join({PROJECT_DIR, path})
}

// Joins path elements (temp allocator unless given one).
join :: proc(parts: []string, allocator := context.temp_allocator) -> string {
	s, _ := filepath.join(parts, allocator)
	return s
}
