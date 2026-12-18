package me.c137.grace

import org.junit.runner.RunWith
import org.junit.runners.Suite

@RunWith(Suite::class)
@Suite.SuiteClasses(
    FixtureTest::class,
    GraceTest::class,
    MusicCoreTest::class,
    MusicTest::class,
    VisualTest::class,
)
class BazelSuite
