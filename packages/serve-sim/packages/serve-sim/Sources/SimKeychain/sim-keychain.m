#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <stdio.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

// The host side is src/sim-keychain.ts. Both sides share the app's TMPDIR:
//   serve-sim-keychain/requests/<name>.json    written by the host with one rename
//   serve-sim-keychain/responses/<nonce>.json  written here with one rename
// The calls run inside the app, so they use the app's keychain entitlements and
// its default access group, which no process outside the app has.

static const size_t kMaxRequestBytes = 1024 * 1024;
// Matches MAX_REQUEST_LIFETIME_MS in src/sim-keychain.ts.
static const double kMaxRequestLifetimeMs = 60 * 1000;
static const size_t kMaxAnswerBytes = 1024 * 1024;
// Leave room for the envelope plus up to 256 op statuses and short, fixed error messages.
static const size_t kAnswerOverheadBytes = 64 * 1024;
static const NSUInteger kMaxOperations = 256;

static BOOL isNonce(id value) {
  return [value isKindOfClass:NSString.class] && [[NSUUID alloc] initWithUUIDString:value] != nil;
}

static CFStringRef accessibleConstant(NSString *name) {
  NSDictionary<NSString *, id> *values = @{
    @"afterFirstUnlock" : (__bridge id)kSecAttrAccessibleAfterFirstUnlock,
    @"afterFirstUnlockThisDeviceOnly" : (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    @"whenUnlocked" : (__bridge id)kSecAttrAccessibleWhenUnlocked,
    @"whenUnlockedThisDeviceOnly" : (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
    @"whenPasscodeSetThisDeviceOnly" : (__bridge id)kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
  };
  return (__bridge CFStringRef)values[name];
}

static NSData *base64(id value) {
  if (![value isKindOfClass:NSString.class]) return nil;
  return [[NSData alloc] initWithBase64EncodedString:value options:0];
}

// Attribute bytes arrive as base64. Some libraries store the account as data and
// others as a string, and the keychain matches the type it stored.
static id attribute(NSData *bytes, BOOL asData) {
  return asData ? bytes : [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
}

// Service, account, and access group identify a generic password. Without an account, a query
// covers every item in the service, as a library that keeps one item per service deletes them.
// Without a service, it covers the account in every service, for a library that sets no service.
// A query needs one of the two, not empty, so it never covers every item, nor every item without
// a service or without an account. Generic is an attribute: matching
// on it would miss an item stored with another value, and the add would then collide.
static NSMutableDictionary *itemQuery(NSDictionary *operation, BOOL needsAccount, NSString **error) {
  id service = operation[@"service"];
  BOOL hasAccount = operation[@"account"] != nil;
  NSData *account = base64(operation[@"account"]);
  BOOL asData = [operation[@"attributesAsData"] isEqual:@YES];
  if (service != nil && ![service isKindOfClass:NSString.class]) {
    *error = @"service must be a string";
    return nil;
  }
  if ((hasAccount || needsAccount) && (account == nil || attribute(account, asData) == nil)) {
    *error = @"needs a base64 account";
    return nil;
  }
  // A query with neither would match every generic password the app can reach.
  if ([service length] == 0 && account.length == 0) {
    *error = @"needs a nonempty service or account";
    return nil;
  }
  NSMutableDictionary *query =
      [@{(__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword} mutableCopy];
  if (service != nil) query[(__bridge id)kSecAttrService] = service;
  if (hasAccount) query[(__bridge id)kSecAttrAccount] = attribute(account, asData);
  if (operation[@"accessGroup"] != nil) {
    if (![operation[@"accessGroup"] isKindOfClass:NSString.class]) {
      *error = @"accessGroup must be a string";
      return nil;
    }
    query[(__bridge id)kSecAttrAccessGroup] = operation[@"accessGroup"];
  }
  return query;
}

static NSDictionary *result(OSStatus status, NSString *error) {
  return error == nil ? @{@"status" : @(status)} : @{@"status" : @(status), @"error" : error};
}

// @ref LLP 0020#the-mailbox — only a matching alias can determine the write's group.
static OSStatus scopeMatchingItem(NSMutableDictionary *query, NSString **error) {
  id groupKey = (__bridge id)kSecAttrAccessGroup;
  NSMutableDictionary *lookup = [query mutableCopy];
  lookup[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitAll;
  lookup[(__bridge id)kSecReturnAttributes] = @YES;
  CFTypeRef found = NULL;
  OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)lookup, &found);
  if (status != errSecSuccess) return status;
  NSArray *matches = (__bridge_transfer NSArray *)found;
  NSString *group = nil;
  for (NSDictionary *match in matches) {
    NSString *nextGroup = match[groupKey];
    if (![nextGroup isKindOfClass:NSString.class] || nextGroup.length == 0) {
      *error = @"keychain did not report an access group";
      return errSecParam;
    }
    if (group != nil && ![group isEqualToString:nextGroup]) {
      *error = @"select an accessGroup for this item";
      return errSecParam;
    }
    group = nextGroup;
  }
  if (group == nil) return errSecItemNotFound;
  query[groupKey] = group;
  return errSecSuccess;
}

// @ref LLP 0020#the-mailbox — resolve an omitted access group before mutating.
static OSStatus scopeMutation(NSMutableDictionary *query, NSString **error) {
  if (query[(__bridge id)kSecAttrAccessGroup] != nil) return errSecSuccess;
  return scopeMatchingItem(query, error);
}

static NSDictionary *deleteItem(NSDictionary *operation, BOOL needsAccount) {
  NSString *error = nil;
  NSMutableDictionary *query = itemQuery(operation, needsAccount, &error);
  if (query == nil) return @{@"status" : @(errSecParam), @"error" : error};
  OSStatus status = scopeMutation(query, &error);
  if (status == errSecSuccess) status = SecItemDelete((__bridge CFDictionaryRef)query);
  return result(status, error);
}

// @ref LLP 0020#the-mailbox — scope every alias before deleting any part of one key.
static NSDictionary *deleteAliases(NSDictionary *operation) {
  id items = operation[@"items"];
  if (![items isKindOfClass:NSArray.class] || [items count] == 0)
    return result(errSecParam, @"needs a nonempty list of aliases");
  NSMutableArray<NSDictionary *> *queries = [NSMutableArray array];
  NSString *group = nil;
  for (id item in items) {
    if (![item isKindOfClass:NSDictionary.class]) return result(errSecParam, @"alias must be an item");
    NSString *error = nil;
    NSMutableDictionary *query = itemQuery(item, YES, &error);
    if (query == nil) return result(errSecParam, error);
    OSStatus status = scopeMatchingItem(query, &error);
    if (status == errSecItemNotFound) continue;
    if (status != errSecSuccess) return result(status, error);
    NSString *nextGroup = query[(__bridge id)kSecAttrAccessGroup];
    if (group != nil && ![group isEqualToString:nextGroup])
      return result(errSecParam, @"select an accessGroup for this item");
    group = nextGroup;
    [queries addObject:query];
  }
  OSStatus outcome = errSecItemNotFound;
  for (NSDictionary *query in queries) {
    OSStatus status = SecItemDelete((__bridge CFDictionaryRef)query);
    if (status == errSecItemNotFound) continue;
    if (status != errSecSuccess) return result(status, nil);
    outcome = errSecSuccess;
  }
  return result(outcome, nil);
}

static NSArray<NSMutableDictionary *> *itemQueries(NSDictionary *operation, NSString *field,
                                           BOOL needsAccount, NSString **error) {
  id items = operation[field];
  if (items == nil) return @[];
  if (![items isKindOfClass:NSArray.class]) {
    *error = [field stringByAppendingString:@" must be a list"];
    return nil;
  }
  NSMutableArray<NSMutableDictionary *> *queries = [NSMutableArray array];
  for (id item in items) {
    if (![item isKindOfClass:NSDictionary.class]) {
      *error = @"query must be an item";
      return nil;
    }
    NSMutableDictionary *query = itemQuery(item, needsAccount, error);
    if (query == nil) return nil;
    [queries addObject:query];
  }
  return queries;
}

static NSData *attributeData(id value) {
  if ([value isKindOfClass:NSData.class]) return value;
  if ([value isKindOfClass:NSString.class]) return [value dataUsingEncoding:NSUTF8StringEncoding];
  return nil;
}

// Missing filters match any value. Account strings and data can name the same item.
static BOOL queriesOverlap(NSDictionary *target, NSDictionary *replacement) {
  for (id field in @[(__bridge id)kSecAttrService, (__bridge id)kSecAttrAccount,
                      (__bridge id)kSecAttrAccessGroup]) {
    id left = target[field];
    id right = replacement[field];
    if (left == nil || right == nil) continue;
    if ([field isEqual:(__bridge id)kSecAttrAccount]) {
      left = attributeData(left);
      right = attributeData(right);
    }
    if (![left isEqual:right]) return NO;
  }
  return YES;
}

static OSStatus scopeDeletions(NSArray<NSMutableDictionary *> *queries,
                               NSMutableArray<NSDictionary *> *scoped, NSString **group,
                               NSString **error) {
  id groupKey = (__bridge id)kSecAttrAccessGroup;
  for (NSMutableDictionary *query in queries) {
    OSStatus status = scopeMatchingItem(query, error);
    if (status == errSecItemNotFound) continue;
    if (status != errSecSuccess) return status;
    NSString *matchGroup = query[groupKey];
    if (*group != nil && ![*group isEqualToString:matchGroup]) {
      *error = @"select an accessGroup for this item";
      return errSecParam;
    }
    *group = matchGroup;
    [scoped addObject:query];
  }
  return errSecSuccess;
}

static OSStatus deleteQueries(NSArray<NSDictionary *> *queries) {
  for (NSDictionary *query in queries) {
    OSStatus status = SecItemDelete((__bridge CFDictionaryRef)query);
    if (status != errSecSuccess && status != errSecItemNotFound) return status;
  }
  return errSecSuccess;
}

static NSDictionary *setItem(NSDictionary *operation, BOOL clearFirst) {
  NSString *error = nil;
  NSMutableDictionary *query = itemQuery(operation, YES, &error);
  NSData *data = base64(operation[@"data"]);
  if (query == nil || data == nil) return @{@"status" : @(errSecParam), @"error" : error ?: @"data must be base64"};
  NSMutableDictionary *attributes = [@{(__bridge id)kSecValueData : data} mutableCopy];
  if (operation[@"generic"] != nil) {
    NSData *generic = base64(operation[@"generic"]);
    id value = generic == nil ? nil : attribute(generic, [operation[@"attributesAsData"] isEqual:@YES]);
    if (value == nil) return @{@"status" : @(errSecParam), @"error" : @"generic must be base64"};
    attributes[(__bridge id)kSecAttrGeneric] = value;
  }
  if (operation[@"accessible"] != nil) {
    CFStringRef accessible = [operation[@"accessible"] isKindOfClass:NSString.class]
        ? accessibleConstant(operation[@"accessible"]) : NULL;
    if (accessible == NULL) return @{@"status" : @(errSecParam), @"error" : @"unknown accessible value"};
    attributes[(__bridge id)kSecAttrAccessible] = (__bridge id)accessible;
  }
  // Validate every query before a clear can remove anything, then reuse the parsed queries.
  NSArray<NSMutableDictionary *> *clears = clearFirst ? itemQueries(operation, @"clears", NO, &error) : @[];
  if (clears == nil || (clearFirst && clears.count == 0))
    return result(errSecParam, error ?: @"a clear query is required");
  NSArray<NSMutableDictionary *> *replacements = itemQueries(operation, @"replaces", YES, &error);
  if (replacements == nil) return @{@"status" : @(errSecParam), @"error" : error};
  for (NSDictionary *replacement in replacements) {
    if (queriesOverlap(query, replacement)) {
      return @{@"status" : @(errSecParam), @"error" : @"replacement can match the item being set"};
    }
  }
  // Scope all mutations first. A refusal must leave credentials in place, and
  // a clear must not change the access group used to update or add the target.
  OSStatus targetStatus = scopeMutation(query, &error);
  if (targetStatus != errSecSuccess && targetStatus != errSecItemNotFound)
    return result(targetStatus, error);
  // @ref LLP 0020#the-mailbox — a replacement stays in the one group being mutated.
  id groupKey = (__bridge id)kSecAttrAccessGroup;
  NSString *resolvedGroup = query[groupKey];
  NSMutableArray<NSDictionary *> *scopedClears = [NSMutableArray array];
  OSStatus status = scopeDeletions(clears, scopedClears, &resolvedGroup, &error);
  if (status != errSecSuccess) return result(status, error);
  NSMutableArray<NSDictionary *> *scopedReplacements = [NSMutableArray array];
  status = scopeDeletions(replacements, scopedReplacements, &resolvedGroup, &error);
  if (status != errSecSuccess) return result(status, error);
  if (resolvedGroup != nil) query[groupKey] = resolvedGroup;

  status = deleteQueries(scopedClears);
  if (status != errSecSuccess) return result(status, error);
  // An account-only clear-and-set must add without a service. An update could match
  // a different service written by the app after the clear.
  status = clearFirst && query[(__bridge id)kSecAttrService] == nil
      ? errSecItemNotFound : targetStatus;
  if (status == errSecSuccess) {
    status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)attributes);
  }
  if (status == errSecItemNotFound) {
    [query addEntriesFromDictionary:attributes];
    status = SecItemAdd((__bridge CFDictionaryRef)query, NULL);
  }
  // Other places a library reads the same key, removed only once the new value is in place. A copy
  // that stays fails the set, as the app could still read the old value there.
  if (status == errSecSuccess) status = deleteQueries(scopedReplacements);
  return result(status, error);
}

static NSString *attributeBase64(id value) {
  return [attributeData(value) base64EncodedStringWithOptions:0];
}

// Attributes only. Values never leave the app through this channel.
// @ref LLP 0020#formats-the-cli-and-host-actions — filter before charging the reply budget.
static NSDictionary *listItems(NSDictionary *operation, size_t *metadataBudget, BOOL serviceLess) {
  NSString *prefix = nil;
  if (serviceLess) {
    id value = operation[@"keyPrefix"];
    if (![value isKindOfClass:NSString.class]) return result(errSecParam, @"needs a key prefix string");
    prefix = value;
  }
  NSMutableDictionary *query = [@{
    (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
    (__bridge id)kSecMatchLimit : (__bridge id)kSecMatchLimitAll,
    (__bridge id)kSecReturnAttributes : @YES,
  } mutableCopy];
  NSDictionary *filters = @{@"service" : (__bridge id)kSecAttrService, @"accessGroup" : (__bridge id)kSecAttrAccessGroup};
  for (NSString *key in filters) {
    id value = operation[key];
    if (value == nil) continue;
    if (![value isKindOfClass:NSString.class]) return @{@"status" : @(errSecParam), @"error" : @"filters must be strings"};
    query[filters[key]] = value;
  }
  CFTypeRef found = NULL;
  OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &found);
  NSArray *rows = status == errSecSuccess ? (__bridge_transfer NSArray *)found : @[];
  NSMutableArray *items = [NSMutableArray array];
  size_t used = 0;
  for (NSDictionary *row in rows) {
    // Security can return the empty default service as data.
    id service = row[(__bridge id)kSecAttrService];
    if (service == nil || ([service isKindOfClass:NSData.class] && [service length] == 0))
      service = @"";
    if (![service isKindOfClass:NSString.class]) continue;
    id rawAccount = row[(__bridge id)kSecAttrAccount];
    if (serviceLess) {
      if ([service length] != 0 || ![rawAccount isKindOfClass:NSString.class]
          || [rawAccount length] <= prefix.length) continue;
      if (prefix.length != 0
          && [rawAccount compare:prefix options:NSLiteralSearch range:NSMakeRange(0, prefix.length)] != NSOrderedSame)
        continue;
    }
    NSString *account = attributeBase64(rawAccount);
    if (account == nil) continue;
    NSMutableDictionary *item = [@{
      @"service" : service,
      @"account" : account,
      @"accountAsData" : @([rawAccount isKindOfClass:NSData.class]),
    } mutableCopy];
    NSString *group = row[(__bridge id)kSecAttrAccessGroup];
    if ([group isKindOfClass:NSString.class]) item[@"accessGroup"] = group;
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:item options:0 error:nil];
    size_t bytes = encoded.length + 1; // Include the array delimiter.
    if (encoded == nil || bytes > *metadataBudget - used)
      return result(errSecParam, @"keychain list exceeds the answer size limit");
    used += bytes;
    [items addObject:item];
  }
  *metadataBudget -= used;
  return @{@"status" : @(status == errSecItemNotFound ? errSecSuccess : status), @"items" : items};
}

static NSDictionary *run(id operation, size_t *metadataBudget) {
  if (![operation isKindOfClass:NSDictionary.class]) return @{@"status" : @(errSecParam), @"error" : @"not an object"};
  NSString *op = operation[@"op"];
  if ([op isEqual:@"set"]) return setItem(operation, NO);
  if ([op isEqual:@"clear-set"]) return setItem(operation, YES);
  if ([op isEqual:@"delete"]) return deleteItem(operation, YES);
  if ([op isEqual:@"delete-service"]) return deleteItem(operation, NO);
  if ([op isEqual:@"delete-aliases"]) return deleteAliases(operation);
  if ([op isEqual:@"list"]) return listItems(operation, metadataBudget, NO);
  if ([op isEqual:@"list-service-less"]) return listItems(operation, metadataBudget, YES);
  return @{@"status" : @(errSecParam), @"error" : @"unknown op"};
}

static BOOL publish(int directory, NSString *nonce, NSArray *results, BOOL expired) {
  NSMutableDictionary *answer = [@{@"nonce" : nonce, @"results" : results} mutableCopy];
  if (expired) answer[@"expired"] = @YES;
  NSData *body = [NSJSONSerialization dataWithJSONObject:answer options:0 error:nil];
  if (body == nil || body.length > kMaxAnswerBytes) return NO;
  NSString *pending = [NSString stringWithFormat:@".%@.%d.pending", nonce, getpid()];
  NSString *done = [nonce stringByAppendingPathExtension:@"json"];
  int fd = openat(directory, pending.UTF8String, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return NO;
  size_t written = 0;
  while (written < body.length) {
    ssize_t count = write(fd, (const char *)body.bytes + written, body.length - written);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) break;
    written += (size_t)count;
  }
  close(fd);
  if (written == body.length && renameat(directory, pending.UTF8String, directory, done.UTF8String) == 0)
    return YES;
  unlinkat(directory, pending.UTF8String, 0);
  return NO;
}

static NSData *readRequest(int directory, const char *name, double *createdAt) {
  int fd = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return nil;
  struct stat info;
  NSData *body = nil;
  if (fstat(fd, &info) == 0 && S_ISREG(info.st_mode) && info.st_uid == getuid() &&
      info.st_nlink == 1 && info.st_size >= 0 && (size_t)info.st_size <= kMaxRequestBytes) {
    size_t size = (size_t)info.st_size;
    NSMutableData *data = [NSMutableData dataWithLength:size + 1];
    size_t used = 0;
    while (used < data.length) {
      ssize_t count = read(fd, (char *)data.mutableBytes + used, data.length - used);
      if (count < 0 && errno == EINTR) continue;
      if (count < 0) { used = data.length; break; }
      if (count == 0) break;
      used += (size_t)count;
    }
    if (used == size) {
      data.length = used;
      body = data;
      *createdAt = info.st_birthtimespec.tv_sec * 1000.0 + info.st_birthtimespec.tv_nsec / 1e6;
    }
  }
  close(fd);
  return body;
}

static void answer(int requests, int responses, NSString *name) {
  // Claimed names drop the .json suffix, so a second process skips them.
  NSString *claimed = [name stringByAppendingFormat:@".%d.claimed", getpid()];
  if (renameat(requests, name.UTF8String, requests, claimed.UTF8String) != 0) return;
  double createdAt;
  NSData *body = readRequest(requests, claimed.UTF8String, &createdAt);
  // The request can carry secrets; it leaves the disk before anything else runs.
  unlinkat(requests, claimed.UTF8String, 0);
  id request = body ? [NSJSONSerialization JSONObjectWithData:body options:0 error:nil] : nil;
  if (![request isKindOfClass:NSDictionary.class] || !isNonce(request[@"nonce"])) return;
  NSString *nonce = request[@"nonce"];
  if (![nonce isEqualToString:[name substringWithRange:NSMakeRange(16, 36)]]) return;
  id operations = request[@"operations"];
  if (![operations isKindOfClass:NSArray.class] || [operations count] > kMaxOperations ||
      ![request[@"expiresAt"] isKindOfClass:NSNumber.class]) {
    fprintf(stderr, "[serve-sim] keychain: ignored an unreadable request\n");
    publish(responses, nonce, @[], NO);
    return;
  }
  double expiresAt = [request[@"expiresAt"] doubleValue];
  // @ref LLP 0020#running-and-closed-apps — reject long-lived requests from earlier builds,
  // even if a new session opens the app just before their original deadline.
  if (expiresAt - createdAt > kMaxRequestLifetimeMs) {
    publish(responses, nonce, @[], NO);
    return;
  }
  if (expiresAt < NSDate.date.timeIntervalSince1970 * 1000) {
    publish(responses, nonce, @[], YES);
    return;
  }
  NSMutableArray *results = [NSMutableArray array];
  size_t metadataBudget = kMaxAnswerBytes - kAnswerOverheadBytes;
  for (id operation in operations) {
    @autoreleasepool {
      [results addObject:run(operation, &metadataBudget)];
    }
  }
  if (!publish(responses, nonce, results, NO))
    fprintf(stderr, "[serve-sim] keychain: could not publish the answer\n");
}

static void drain(int requests, int responses) {
  DIR *directory = fdopendir(requests);
  if (directory == NULL) {
    close(requests);
    return;
  }
  NSMutableArray<NSString *> *names = [NSMutableArray array];
  struct dirent *entry;
  while ((entry = readdir(directory)) != NULL) {
    NSString *name = [NSString stringWithUTF8String:entry->d_name];
    if (name.length == 57 && [name hasSuffix:@".json"] &&
        [name characterAtIndex:15] == '-' && isNonce([name substringWithRange:NSMakeRange(16, 36)]))
      [names addObject:name];
  }
  for (NSString *name in [names sortedArrayUsingSelector:@selector(compare:)]) {
    @autoreleasepool {
      answer(dirfd(directory), responses, name);
    }
  }
  closedir(directory);
}

// Polled like the clipboard reader. Creating the folders on each pass also covers an app that
// empties its tmp folder.
static const int64_t kPollIntervalNs = 100 * NSEC_PER_MSEC;

static dispatch_queue_t mailboxQueue;
static NSString *mailboxTemp;
// Held for the life of the app; ARC would otherwise release it when the setup function returns.
static dispatch_source_t pollTimer;

static int mailboxDirectory(int parent, const char *name) {
  if (mkdirat(parent, name, 0700) != 0 && errno != EEXIST) return -1;
  return openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
}

static void pollMailbox(NSString *temp) {
  int tmp = open(temp.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (tmp < 0) return;
  int root = mailboxDirectory(tmp, "serve-sim-keychain");
  close(tmp);
  if (root < 0) return;
  int responses = mailboxDirectory(root, "responses");
  if (responses >= 0) {
    int requests = mailboxDirectory(root, "requests");
    if (requests >= 0) drain(requests, responses);
    close(responses);
  }
  close(root);
}

// Strictly longer than the host's sync delivery timeout (4.5 s) so the host aborts startup
// publication cleanly before the app unblocks its main thread, while staying below launch watchdogs.
static const int kSyncTimeoutMs = 6000;

static int64_t monotonicMs(void) {
  struct timespec now;
  if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0;
  return (int64_t)now.tv_sec * 1000 + (int64_t)(now.tv_nsec / 1000000);
}

static int64_t wallClockMs(void) {
  struct timespec now;
  if (clock_gettime(CLOCK_REALTIME, &now) != 0) return 0;
  return (int64_t)now.tv_sec * 1000 + (int64_t)(now.tv_nsec / 1000000);
}

static BOOL waitSocket(int sockFd, short events, int64_t deadline) {
  for (;;) {
    int64_t remaining = deadline - monotonicMs();
    if (remaining <= 0) return NO;
    struct pollfd pfd = {.fd = sockFd, .events = events};
    int rc = poll(&pfd, 1, remaining > INT_MAX ? INT_MAX : (int)remaining);
    if (rc < 0 && errno == EINTR) continue;
    return rc > 0;
  }
}

// Wakes the host session so pending writes reach the app-owned mailbox before the first read.
// Carries only the bundle ID and sync timeout deadline; requests still arrive solely through the hardened mailbox.
static void syncWithSession(void) {
  const char *sockPath = getenv("SERVE_SIM_KEYCHAIN_SYNC_SOCK");
  if (sockPath == NULL || sockPath[0] != '/') return;
  struct sockaddr_un addr = {0};
  size_t pathLen = strlen(sockPath);
  if (pathLen >= sizeof(addr.sun_path)) return;

  NSString *bundleId = NSBundle.mainBundle.bundleIdentifier;
  if (![bundleId isKindOfClass:NSString.class] || bundleId.length == 0 || bundleId.length > 255)
    return;
  int64_t wallNow = wallClockMs();
  int64_t deadline = monotonicMs() + kSyncTimeoutMs;
  NSDictionary *request = wallNow > 0
      ? @{@"bundleId" : bundleId, @"deadlineMs" : @(wallNow + kSyncTimeoutMs)}
      : @{@"bundleId" : bundleId};
  NSData *json = [NSJSONSerialization dataWithJSONObject:request options:0 error:nil];
  if (json == nil) return;
  NSMutableData *payload = [json mutableCopy];
  [payload appendBytes:"\n" length:1];

  int sockFd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (sockFd < 0) return;
  int one = 1;
  (void)setsockopt(sockFd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
  int fdFlags = fcntl(sockFd, F_GETFD);
  if (fdFlags >= 0) (void)fcntl(sockFd, F_SETFD, fdFlags | FD_CLOEXEC);
  int fl = fcntl(sockFd, F_GETFL);
  if (fl < 0 || fcntl(sockFd, F_SETFL, fl | O_NONBLOCK) != 0) {
    close(sockFd);
    return;
  }

  addr.sun_family = AF_UNIX;
  memcpy(addr.sun_path, sockPath, pathLen + 1);

  int connectRc;
  do {
    connectRc = connect(sockFd, (struct sockaddr *)&addr, sizeof(addr));
  } while (connectRc < 0 && errno == EINTR);
  if (connectRc < 0) {
    if (errno != EINPROGRESS || !waitSocket(sockFd, POLLOUT, deadline)) {
      close(sockFd);
      return;
    }
    int soerr = 0;
    socklen_t soerrLen = sizeof(soerr);
    if (getsockopt(sockFd, SOL_SOCKET, SO_ERROR, &soerr, &soerrLen) != 0 || soerr != 0) {
      close(sockFd);
      return;
    }
  }

  const char *bytes = (const char *)payload.bytes;
  size_t total = payload.length;
  size_t sent = 0;
  while (sent < total) {
    ssize_t written = write(sockFd, bytes + sent, total - sent);
    if (written > 0) {
      sent += (size_t)written;
      continue;
    }
    if (written < 0 && errno == EINTR) continue;
    if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) &&
        waitSocket(sockFd, POLLOUT, deadline))
      continue;
    close(sockFd);
    return;
  }

  char reply[256];
  size_t received = 0;
  while (received < sizeof(reply)) {
    ssize_t got = read(sockFd, reply + received, sizeof(reply) - received);
    if (got > 0) {
      if (memchr(reply + received, '\n', (size_t)got) != NULL) break;
      received += (size_t)got;
      continue;
    }
    if (got == 0) break;
    if (errno == EINTR) continue;
    if ((errno == EAGAIN || errno == EWOULDBLOCK) && waitSocket(sockFd, POLLIN, deadline)) continue;
    break;
  }
  close(sockFd);
}

__attribute__((constructor))
static void sim_keychain_init(void) {
  static dispatch_once_t initOnce;
  dispatch_once(&initOnce, ^{
    const char *tmp = getenv("TMPDIR");
    if (tmp == NULL || tmp[0] == '\0') return;
    NSString *temp = [[NSString stringWithUTF8String:tmp] stringByStandardizingPath];
    if (temp == nil) return;
    // Keep dyld's constructor fast and lock-free: syncWithSession() runs immediately after dlopen()
    // returns via serve_sim_keychain_sync(), outside dyld's loader lock.
    mailboxTemp = temp;
    mailboxQueue = dispatch_queue_create("dev.expo.serve-sim.keychain", DISPATCH_QUEUE_SERIAL);
    pollTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, mailboxQueue);
    dispatch_source_set_timer(
        pollTimer,
        dispatch_time(DISPATCH_TIME_NOW, kPollIntervalNs),
        kPollIntervalNs,
        kPollIntervalNs / 4);
    dispatch_source_set_event_handler(pollTimer, ^{
      @autoreleasepool {
        pollMailbox(mailboxTemp);
      }
    });
    dispatch_resume(pollTimer);
  });
}

__attribute__((visibility("default")))
void serve_sim_keychain_sync(void) {
  if (mailboxQueue == nil || mailboxTemp == nil) return;
  static dispatch_once_t syncOnce;
  dispatch_once(&syncOnce, ^{
    dispatch_sync(mailboxQueue, ^{
      @autoreleasepool {
        syncWithSession();
        pollMailbox(mailboxTemp);
      }
    });
  });
}
