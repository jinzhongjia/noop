#import <CoreGraphics/CoreGraphics.h>
#import <AppKit/AppKit.h>
#include <stdint.h>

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
    CGEventRef ev = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
    if (ev) {
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

void noop_macos_mouse_move_rel(int16_t dx, int16_t dy) {
    CGPoint cur = current_mouse_pos();
    CGPoint pt = CGPointMake(cur.x + dx, cur.y + dy);
    CGEventRef ev = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
    if (ev) {
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaX, dx);
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaY, dy);
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

// button: 0=left, 1=middle, 2=right
void noop_macos_mouse_button(int is_down, int button, int has_pos, uint16_t x, uint16_t y) {
    CGPoint pt = has_pos ? normalized_to_display(x, y) : current_mouse_pos();
    CGEventType type;
    CGMouseButton btn;
    if (button == 2) {
        btn = kCGMouseButtonRight;
        type = is_down ? kCGEventRightMouseDown : kCGEventRightMouseUp;
    } else if (button == 1) {
        btn = kCGMouseButtonCenter;
        type = is_down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
    } else {
        btn = kCGMouseButtonLeft;
        type = is_down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp;
    }
    CGEventRef ev = CGEventCreateMouseEvent(NULL, type, pt, btn);
    if (ev) {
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
