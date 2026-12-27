import type { Order, OrderBookLevel } from "./types.js";

/**
 * Immutable (persistent, path-copying) AVL Balanced Binary Search Tree node
 * representing one price level with a FIFO queue of resting orders.
 */
export interface PriceLevelNode {
  readonly price: number;
  readonly orders: readonly Order[];
  readonly totalQty: number;
  readonly height: number;
  readonly left: PriceLevelNode | null;
  readonly right: PriceLevelNode | null;
}

function roundQty(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function h(node: PriceLevelNode | null): number {
  return node === null ? 0 : node.height;
}

function makeNode(
  price: number,
  orders: readonly Order[],
  totalQty: number,
  left: PriceLevelNode | null,
  right: PriceLevelNode | null,
): PriceLevelNode {
  const lh = left === null ? 0 : left.height;
  const rh = right === null ? 0 : right.height;
  return {
    price,
    orders,
    totalQty,
    height: (lh > rh ? lh : rh) + 1,
    left,
    right,
  };
}

function rotateRight(y: PriceLevelNode): PriceLevelNode {
  const x = y.left!;
  const t2 = x.right;
  const newY = makeNode(y.price, y.orders, y.totalQty, t2, y.right);
  return makeNode(x.price, x.orders, x.totalQty, x.left, newY);
}

function rotateLeft(x: PriceLevelNode): PriceLevelNode {
  const y = x.right!;
  const t2 = y.left;
  const newX = makeNode(x.price, x.orders, x.totalQty, x.left, t2);
  return makeNode(y.price, y.orders, y.totalQty, newX, y.right);
}

function balance(node: PriceLevelNode): PriceLevelNode {
  const bf = h(node.left) - h(node.right);
  if (bf > 1) {
    const left = node.left!;
    if (h(left.left) < h(left.right)) {
      const rotatedLeft = rotateLeft(left);
      return rotateRight(
        makeNode(node.price, node.orders, node.totalQty, rotatedLeft, node.right),
      );
    }
    return rotateRight(node);
  }
  if (bf < -1) {
    const right = node.right!;
    if (h(right.right) < h(right.left)) {
      const rotatedRight = rotateRight(right);
      return rotateLeft(
        makeNode(node.price, node.orders, node.totalQty, node.left, rotatedRight),
      );
    }
    return rotateLeft(node);
  }
  return node;
}

function appendOrder(orders: readonly Order[], order: Order): Order[] {
  const len = orders.length;
  const out = new Array<Order>(len + 1);
  for (let i = 0; i < len; i++) out[i] = orders[i];
  out[len] = order;
  return out;
}

/**
 * Inserts a resting order into the price-level AVL tree in O(log P) time
 * with FIFO ordering preserved within each price level.
 */
export function avlInsertOrder(
  root: PriceLevelNode | null,
  order: Order,
): PriceLevelNode {
  if (root === null) {
    return {
      price: order.price,
      orders: [order],
      totalQty: order.remaining,
      height: 1,
      left: null,
      right: null,
    };
  }

  if (order.price < root.price) {
    const newLeft = avlInsertOrder(root.left, order);
    return balance(makeNode(root.price, root.orders, root.totalQty, newLeft, root.right));
  }

  if (order.price > root.price) {
    const newRight = avlInsertOrder(root.right, order);
    return balance(makeNode(root.price, root.orders, root.totalQty, root.left, newRight));
  }

  // Same price level: append to FIFO queue (tree shape & height unchanged)
  return {
    price: root.price,
    orders: appendOrder(root.orders, order),
    totalQty: roundQty(root.totalQty + order.remaining),
    height: root.height,
    left: root.left,
    right: root.right,
  };
}

/** Returns the lowest-price node (best ask) in O(log P). */
export function avlMinNode(root: PriceLevelNode | null): PriceLevelNode | null {
  let curr = root;
  while (curr !== null && curr.left !== null) {
    curr = curr.left;
  }
  return curr;
}

/** Returns the highest-price node (best bid) in O(log P). */
export function avlMaxNode(root: PriceLevelNode | null): PriceLevelNode | null {
  let curr = root;
  while (curr !== null && curr.right !== null) {
    curr = curr.right;
  }
  return curr;
}

/** Removes the lowest-price node (best ask) in O(log P), rebalancing along the path. */
export function avlRemoveMin(root: PriceLevelNode): PriceLevelNode | null {
  if (root.left === null) {
    return root.right;
  }
  const newLeft = avlRemoveMin(root.left);
  return balance(makeNode(root.price, root.orders, root.totalQty, newLeft, root.right));
}

/** Removes the highest-price node (best bid) in O(log P), rebalancing along the path. */
export function avlRemoveMax(root: PriceLevelNode): PriceLevelNode | null {
  if (root.right === null) {
    return root.left;
  }
  const newRight = avlRemoveMax(root.right);
  return balance(makeNode(root.price, root.orders, root.totalQty, root.left, newRight));
}

/** Replaces the orders & totalQty of the lowest-price node in O(log P) (shape unchanged). */
export function avlReplaceMin(
  root: PriceLevelNode,
  orders: readonly Order[],
  totalQty: number,
): PriceLevelNode {
  if (root.left === null) {
    return {
      price: root.price,
      orders,
      totalQty,
      height: root.height,
      left: null,
      right: root.right,
    };
  }
  return {
    price: root.price,
    orders: root.orders,
    totalQty: root.totalQty,
    height: root.height,
    left: avlReplaceMin(root.left, orders, totalQty),
    right: root.right,
  };
}

/** Replaces the orders & totalQty of the highest-price node in O(log P) (shape unchanged). */
export function avlReplaceMax(
  root: PriceLevelNode,
  orders: readonly Order[],
  totalQty: number,
): PriceLevelNode {
  if (root.right === null) {
    return {
      price: root.price,
      orders,
      totalQty,
      height: root.height,
      left: root.left,
      right: null,
    };
  }
  return {
    price: root.price,
    orders: root.orders,
    totalQty: root.totalQty,
    height: root.height,
    left: root.left,
    right: avlReplaceMax(root.right, orders, totalQty),
  };
}

/** In-order walk (lowest price first) collecting individual resting orders. */
export function avlCollectOrdersAsc(root: PriceLevelNode | null): Order[] {
  const out: Order[] = [];
  function walk(node: PriceLevelNode | null): void {
    if (node === null) return;
    walk(node.left);
    const list = node.orders;
    for (let i = 0; i < list.length; i++) out.push(list[i]);
    walk(node.right);
  }
  walk(root);
  return out;
}

/** Reverse in-order walk (highest price first) collecting individual resting orders. */
export function avlCollectOrdersDesc(root: PriceLevelNode | null): Order[] {
  const out: Order[] = [];
  function walk(node: PriceLevelNode | null): void {
    if (node === null) return;
    walk(node.right);
    const list = node.orders;
    for (let i = 0; i < list.length; i++) out.push(list[i]);
    walk(node.left);
  }
  walk(root);
  return out;
}

/** In-order walk (lowest price first) directly emitting aggregated OrderBookLevels. */
export function avlCollectLevelsAsc(root: PriceLevelNode | null): OrderBookLevel[] {
  const out: OrderBookLevel[] = [];
  let cumulative = 0;
  function walk(node: PriceLevelNode | null): void {
    if (node === null) return;
    walk(node.left);
    cumulative = roundQty(cumulative + node.totalQty);
    out.push({
      price: node.price,
      qty: node.totalQty,
      total: cumulative,
      orders: node.orders.length,
    });
    walk(node.right);
  }
  walk(root);
  return out;
}

/** Reverse in-order walk (highest price first) directly emitting aggregated OrderBookLevels. */
export function avlCollectLevelsDesc(root: PriceLevelNode | null): OrderBookLevel[] {
  const out: OrderBookLevel[] = [];
  let cumulative = 0;
  function walk(node: PriceLevelNode | null): void {
    if (node === null) return;
    walk(node.right);
    cumulative = roundQty(cumulative + node.totalQty);
    out.push({
      price: node.price,
      qty: node.totalQty,
      total: cumulative,
      orders: node.orders.length,
    });
    walk(node.left);
  }
  walk(root);
  return out;
}
