// Transparent cursor pagination for the generated list methods. Every list
// response carries `items`, `next_cursor`, and `has_more`; iterating a Page
// walks every page, while the object exposes the raw response for a caller
// who wants exactly one. A list that returns everything at once has no next
// page to fetch.

export interface ListResponse<ItemT> {
  items: ItemT[];
  has_more: boolean;
  next_cursor?: string | null;
}

export class Page<
  ItemT,
  ResponseT extends ListResponse<ItemT>,
> implements AsyncIterable<ItemT> {
  constructor(
    readonly response: ResponseT,
    private readonly fetchNext?: (
      cursor: string
    ) => Promise<Page<ItemT, ResponseT>>
  ) {}

  get items(): ItemT[] {
    return this.response.items;
  }

  get hasMore(): boolean {
    return this.response.has_more;
  }

  get nextCursor(): string | null {
    return this.response.next_cursor ?? null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<ItemT> {
    let page: Page<ItemT, ResponseT> = this;
    for (;;) {
      yield* page.items;
      const cursor = page.nextCursor;
      if (!page.hasMore || cursor == null || !this.fetchNext) return;
      page = await this.fetchNext(cursor);
    }
  }
}
