//! The five tray glyphs, drawn from shapes so the state never depends on
//! colour alone and no image asset is needed. Provisional artwork: swap in the
//! brand mark by replacing `coverage` (the shapes only have to stay distinct).

use crate::state::TrayState;

pub const SIZE: u32 = 64;
const C: f32 = 32.0;

fn dist(x: f32, y: f32) -> f32 {
    ((x - C).powi(2) + (y - C).powi(2)).sqrt()
}

fn ring(x: f32, y: f32) -> bool {
    let d = dist(x, y);
    (17.0..=23.0).contains(&d)
}

/// Same side of every edge: inside the triangle.
fn in_triangle(px: f32, py: f32, a: (f32, f32), b: (f32, f32), c: (f32, f32)) -> bool {
    let sign = |p1: (f32, f32), p2: (f32, f32)| (px - p2.0) * (p1.1 - p2.1) - (p1.0 - p2.0) * (py - p2.1);
    let d1 = sign(a, b);
    let d2 = sign(b, c);
    let d3 = sign(c, a);
    let neg = d1 < 0.0 || d2 < 0.0 || d3 < 0.0;
    let pos = d1 > 0.0 || d2 > 0.0 || d3 > 0.0;
    !(neg && pos)
}

/// Is the pixel centre `(x, y)` part of the glyph?
pub fn coverage(state: TrayState, x: f32, y: f32) -> bool {
    match state {
        // A solid disc.
        TrayState::Running => dist(x, y) <= 23.0,
        // A ring with a dot inside.
        TrayState::Starting => ring(x, y) || dist(x, y) <= 8.0,
        // An empty ring.
        TrayState::Stopped => ring(x, y),
        // A triangle with an exclamation mark cut out.
        TrayState::Unresponsive => {
            let tri = in_triangle(x, y, (32.0, 6.0), (59.0, 56.0), (5.0, 56.0));
            let bar = (x - 32.0).abs() <= 3.5 && (24.0..=41.0).contains(&y);
            let dot = ((x - 32.0).powi(2) + (y - 48.0).powi(2)).sqrt() <= 3.8;
            tri && !bar && !dot
        }
        // A ring struck through.
        TrayState::NotInstalled => ring(x, y) || ((x + y - 2.0 * C).abs() <= 3.2 && dist(x, y) <= 27.0),
    }
}

fn mask(state: TrayState) -> Vec<bool> {
    let mut m = Vec::with_capacity((SIZE * SIZE) as usize);
    for row in 0..SIZE {
        for col in 0..SIZE {
            m.push(coverage(state, col as f32 + 0.5, row as f32 + 0.5));
        }
    }
    m
}

/// RGBA pixels, `SIZE` x `SIZE`. With `template` (macOS) the glyph is black on
/// transparent and the system recolours it for the menu bar's theme. Elsewhere
/// it is dark with a thin light halo so it reads on a dark or a light bar.
pub fn render(state: TrayState, template: bool) -> Vec<u8> {
    let m = mask(state);
    let n = SIZE as i32;
    let at = |x: i32, y: i32| x >= 0 && y >= 0 && x < n && y < n && m[(y * n + x) as usize];
    let mut out = vec![0u8; (SIZE * SIZE * 4) as usize];
    for y in 0..n {
        for x in 0..n {
            let i = ((y * n + x) * 4) as usize;
            if at(x, y) {
                out[i..i + 4].copy_from_slice(&[20, 24, 33, 255]);
            } else if !template {
                let near = (-2..=2).any(|dy| (-2..=2).any(|dx| at(x + dx, y + dy)));
                if near {
                    out[i..i + 4].copy_from_slice(&[255, 255, 255, 230]);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [TrayState; 5] = [
        TrayState::Running,
        TrayState::Starting,
        TrayState::Stopped,
        TrayState::Unresponsive,
        TrayState::NotInstalled,
    ];

    fn alpha_shape(state: TrayState) -> Vec<bool> {
        render(state, true).chunks(4).map(|p| p[3] > 0).collect()
    }

    #[test]
    fn every_state_draws_something_of_the_right_size() {
        for s in ALL {
            let px = render(s, false);
            assert_eq!(px.len(), (SIZE * SIZE * 4) as usize);
            assert!(alpha_shape(s).iter().any(|&b| b), "{s:?} is empty");
        }
    }

    #[test]
    fn the_five_shapes_differ_pairwise_by_form_not_colour() {
        for (i, a) in ALL.iter().enumerate() {
            for b in &ALL[i + 1..] {
                let (sa, sb) = (alpha_shape(*a), alpha_shape(*b));
                let diff = sa.iter().zip(&sb).filter(|(x, y)| x != y).count();
                assert!(diff > 100, "{a:?} and {b:?} differ by only {diff} pixels");
            }
        }
    }

    #[test]
    fn the_template_is_monochrome_black() {
        for p in render(TrayState::Running, true).chunks(4).filter(|p| p[3] > 0) {
            assert_eq!(&p[..3], &[20, 24, 33]);
        }
    }

    #[test]
    fn the_coloured_icon_has_a_halo_the_template_does_not() {
        let halo = |t: bool| render(TrayState::Running, t).chunks(4).filter(|p| p[0] == 255).count();
        assert!(halo(false) > 0);
        assert_eq!(halo(true), 0);
    }
}
