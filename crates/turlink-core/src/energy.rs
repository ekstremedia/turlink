//! Approximate active calories from walking pace, moving time and current weight.
//! The 2024 Adult Compendium's level walking categories are estimates for a population.
//! They cannot tell terrain, effort, a carried load or individual metabolism from GPS.
//! See <https://pacompendium.com/walking/> (17151–17152, 17170, 17190, 17200–17231).

/// Estimate for one walked stretch, excluding the energy of resting during that time.
/// Use the nearest available pace category above 5 mph rather than extrapolating to a run.
pub fn active_kcal(distance_m: f64, moving_s: f64, weight_kg: f64) -> f64 {
    if moving_s <= 0.0 || distance_m <= 0.0 || weight_kg <= 0.0 {
        return 0.0;
    }
    let hours = moving_s / 3600.0;
    // Compare in metres so a category boundary survives the miles conversion.
    let metres_per_hour = distance_m / hours;
    const MILE: f64 = 1609.344;
    let met = if metres_per_hour < 2.0 * MILE {
        2.3
    } else if metres_per_hour < 2.5 * MILE {
        2.8
    } else if metres_per_hour < 2.8 * MILE {
        3.0
    } else if metres_per_hour < 3.5 * MILE {
        3.8
    } else if metres_per_hour < 4.0 * MILE {
        4.8
    } else if metres_per_hour < 4.5 * MILE {
        5.5
    } else if metres_per_hour < 5.0 * MILE {
        7.0
    } else {
        8.5
    };
    (met - 1.0) * weight_kg * hours
}

#[cfg(test)]
mod tests {
    use super::active_kcal;

    #[test]
    fn a_moving_hour_excludes_one_resting_met_and_scales_with_weight() {
        assert_eq!(active_kcal(5000.0, 3600.0, 70.0), 196.0);
        assert_eq!(active_kcal(2500.0, 1800.0, 80.0), 112.0);
        assert_eq!(active_kcal(5000.0, 0.0, 70.0), 0.0);
        assert_eq!(active_kcal(0.0, 3600.0, 70.0), 0.0);
    }

    #[test]
    fn speed_categories_have_a_lower_boundary_and_a_finite_top() {
        assert!(active_kcal(3.5 * 1609.344, 3600.0, 80.0) > active_kcal(3.49 * 1609.344, 3600.0, 80.0));
        assert_eq!(active_kcal(20000.0, 3600.0, 80.0), 600.0);
    }
}
