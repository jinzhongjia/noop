#import <CoreGraphics/CoreGraphics.h>
#import <AppKit/AppKit.h>
#include <stdint.h>
#include <stdatomic.h>

// Bitmask of currently pressed buttons (bit n = button n: 0 left, 1 middle, 2 right, 3 back, 4 forward).
static _Atomic int g_held_buttons = 0;

// Pick the event type/button for pointer motion: dragged while any button is held, else moved.
static void motion_type(CGEventType *type, CGMouseButton *btn) {
    int held = atomic_load(&g_held_buttons);
    if (held & 1) {
        *type = kCGEventLeftMouseDragged; *btn = kCGMouseButtonLeft;
    } else if (held & 4) {
        *type = kCGEventRightMouseDragged; *btn = kCGMouseButtonRight;
    } else if (held & 2) {
        *type = kCGEventOtherMouseDragged; *btn = kCGMouseButtonCenter;
    } else if (held & 8) {
        *type = kCGEventOtherMouseDragged; *btn = (CGMouseButton)3;
    } else if (held & 16) {
        *type = kCGEventOtherMouseDragged; *btn = (CGMouseButton)4;
    } else {
        *type = kCGEventMouseMoved; *btn = kCGMouseButtonLeft;
    }
}

static CGPoint normalized_to_display(uint16_t x, uint16_t y) {
    CGRect bounds = CGDisplayBounds(CGMainDisplayID());
    double px = bounds.origin.x + ((double)x / 65535.0) * bounds.size.width;
    double py = bounds.origin.y + ((double)y / 65535.0) * bounds.size.height;
    return CGPointMake(px, py);
}

static CGPoint current_mouse_pos(void) {
    CGEventRef ev = CGEventCreate(NULL);
    if (!ev) return CGPointZero;
    CGPoint pt = CGEventGetLocation(ev);
    CFRelease(ev);
    return pt;
}

void noop_macos_mouse_move_abs(uint16_t x, uint16_t y) {
    CGPoint pt = normalized_to_display(x, y);
    CGEventType type; CGMouseButton mbtn;
    motion_type(&type, &mbtn);
    CGEventRef ev = CGEventCreateMouseEvent(NULL, type, pt, mbtn);
    if (ev) {
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

void noop_macos_mouse_move_rel(int16_t dx, int16_t dy) {
    CGPoint cur = current_mouse_pos();
    CGPoint pt = CGPointMake(cur.x + dx, cur.y + dy);
    CGEventType type; CGMouseButton mbtn;
    motion_type(&type, &mbtn);
    CGEventRef ev = CGEventCreateMouseEvent(NULL, type, pt, mbtn);
    if (ev) {
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaX, dx);
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaY, dy);
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

// button: 0=left, 1=middle, 2=right, 3=back, 4=forward
void noop_macos_mouse_button(int is_down, int button, int has_pos, uint16_t x, uint16_t y) {
    CGPoint pt = has_pos ? normalized_to_display(x, y) : current_mouse_pos();
    CGEventType type;
    CGMouseButton btn;
    int bit;
    if (button == 2) {
        btn = kCGMouseButtonRight; bit = 4;
        type = is_down ? kCGEventRightMouseDown : kCGEventRightMouseUp;
    } else if (button == 1 || button == 3 || button == 4) {
        // CG "other" buttons: 2=center, 3=back, 4=forward.
        btn = (CGMouseButton)(button == 1 ? 2 : button);
        bit = 1 << button;
        type = is_down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
    } else {
        btn = kCGMouseButtonLeft; bit = 1;
        type = is_down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp;
    }
    if (is_down) atomic_fetch_or(&g_held_buttons, bit);
    else atomic_fetch_and(&g_held_buttons, ~bit);
    CGEventRef ev = CGEventCreateMouseEvent(NULL, type, pt, btn);
    if (ev) {
        if (type == kCGEventOtherMouseDown || type == kCGEventOtherMouseUp) {
            CGEventSetIntegerValueField(ev, kCGMouseEventButtonNumber, (int64_t)btn);
        }
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

void noop_macos_mouse_wheel(double dx, double dy) {
    CGEventRef ev = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitPixel, 2, (int32_t)(-dy), (int32_t)(-dx));
    if (ev) {
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

void noop_macos_key_event(int is_down, uint16_t keycode, uint64_t flags) {
    CGEventRef ev = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)keycode, is_down != 0);
    if (ev) {
        if (flags != 0) {
            CGEventSetFlags(ev, (CGEventFlags)flags);
        }
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}
