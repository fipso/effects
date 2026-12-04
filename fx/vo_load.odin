#+build !js
package fx

import "core:encoding/json"
import "core:fmt"
import "core:os"

load_vo :: proc(path: string, allocator := context.allocator) -> (v: Vo, ok: bool) {
	data, err := os.read_entire_file(path, allocator)
	if err != nil {
		fmt.eprintln("fx: cannot read", path, err)
		return
	}
	if e := json.unmarshal(data, &v, allocator = allocator); e != nil {
		fmt.eprintln("fx: bad timeline", path, e)
		return
	}
	return v, true
}
