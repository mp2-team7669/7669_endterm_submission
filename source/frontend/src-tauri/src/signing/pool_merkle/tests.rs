use alloy_primitives::{B256, U256, b256};

use super::*;

#[test]
fn compressed_last_leaf_matches_the_sdk_vector() {
    let leaf = b256!("1767a43fcaeca29c8311e1664b245fd45e7c5229f589783c8c18afe755692cab");
    let prefix = [11, 22, 33, 44].map(|value| B256::from(U256::from(value).to_be_bytes::<32>()));
    let mut leaves = prefix.to_vec();
    leaves.push(leaf);
    let root = b256!("11411a141b68e3255bca0703719efcdb964d722d867409b98e2d5aaef456bb97");
    verify_leaves::<18>(leaves.clone(), root).unwrap();
    assert!(verify_leaves::<18>(leaves.clone(), B256::repeat_byte(7)).is_err());
    let proof = Path::<18>::from_leaves(leaves.clone(), leaf, root).unwrap();
    assert_eq!(proof.index, 1);
    assert_eq!(proof.depth, 1);
    assert_eq!(
        proof.siblings[0],
        b256!("167f7ca29239855cc3bfac87bc3a8000bfc2ccf2e7fc0b23583142e01430eea6")
    );
    assert!(proof.siblings[1..].iter().all(B256::is_zero));
    assert!(Path::<18>::from_leaves(leaves.clone(), leaf, B256::repeat_byte(7)).is_err());
    leaves.swap(2, 3);
    assert!(verify_leaves::<18>(leaves.clone(), root).is_err());
    assert!(Path::<18>::from_leaves(leaves, leaf, root).is_err());
}

#[test]
fn refuses_oversize_duplicate_or_non_field_leaves() {
    let target = B256::repeat_byte(1);
    assert!(Path::<1>::from_leaves(vec![target; 3], target, target).is_err());
    assert!(Path::<2>::from_leaves(vec![target; 2], target, target).is_err());
    assert!(Path::<2>::from_leaves(vec![target, B256::repeat_byte(255)], target, target).is_err());
    let singleton = Path::<2>::from_leaves(vec![target], target, target).unwrap();
    assert_eq!((singleton.index, singleton.depth), (0, 0));
}
